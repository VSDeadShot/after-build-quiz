import type { CommandRunInput, CommandRunResult, EngineInterface, Register } from 'claude-code'

import { peekActive, updateActive } from './active.ts'
import { parseArgs } from './args.ts'
import { detectCommits, parseCommit } from './detect.ts'
import type { DetectInput } from './detect.ts'
import { makeLine } from './line.ts'
import type { Line } from './line.ts'
import { checkDataDir, resolveDataDir, safeDataDirOf } from './paths.ts'
import type { DataDirVerdict, SafeDataDir } from './paths.ts'
import { isPausingPrompt, pauseIfLive, statusLine, viewOf } from './pause.ts'
import type { QuizView } from './pause.ts'
import { peekQueue } from './queue.ts'
import type { Queue, QueueIO } from './queue.ts'
import { drawRow, makeRows } from './rows.tsx'
import type { Rows } from './rows.tsx'
import { readSettings } from './settings.ts'
import type { Settings } from './settings.ts'
import { NOTICES } from './steps.ts'
import { sweepRepos } from './sweep.ts'

// Hard rule (AGENTS): no hook throws, blocks or noticeably slows a command.
// A commit command costs two in-process calls before it runs; everything else
// happens on a timer after its result has gone back.
//
// The engine requires every function `$` is passed to be declared at the top
// of this file, so the per-load state travels in `State`.

type State = {
  settings: Settings
  trackedCwd: string | undefined
  line: Line // one step at a time: no in-process races on queue.json or active.json
  dataDirVerdict: DataDirVerdict | undefined
  shownOnce: Set<string>
  // How this session sees the quiz in active.json: read at session start and again after a commit or a
  // sweep (another session may have changed it), and kept in step by the pause below (and by /quiz).
  // Only a 'live' view makes a prompt or a session end touch the file. A read that fails keeps it. It goes
  // with the session it was seen in: /clear and /resume bring another id.
  quiz: { view: QuizView; sessionId: string | undefined }
  isInteractive: boolean // false under `claude -p` and the SDK, where no row can be shown
  rows: Rows | undefined // this load's placed rows, from session start on
}

const oneLine = (error: unknown): string => String(error).replace(/\s+/g, ' ').trim()

function noticeOnce($: EngineInterface, state: State, kind: string, text: string) {
  if (state.shownOnce.has(kind)) return
  state.shownOnce.add(kind)
  $.ui.log(text)
}

function debug($: EngineInterface, text: string) {
  $.ui.log(`after-build-quiz: ${text}`, { to: 'debug' })
}

function ioOf($: EngineInterface): QueueIO {
  return {
    read: async path => {
      const text = await $.fs.read(path)
      if (typeof text !== 'string') throw new Error(`${path} did not read as text`)
      return text
    },
    write: (path, text) => $.fs.write(path, text),
    exists: path => $.fs.exists(path),
  }
}

async function dataDirOf($: EngineInterface, state: State): Promise<string> {
  return resolveDataDir(state.settings.dataDir, {
    USERPROFILE: await $.env.get('USERPROFILE'),
    HOME: await $.env.get('HOME'),
  })
}

async function isoNow($: EngineInterface): Promise<string> {
  return new Date(await $.clock.now()).toISOString()
}

// The data folder, once it is known to be outside any repo; undefined means
// do not write (told once if it is inside a repo, retried if it could not be checked).
async function safeDataDir($: EngineInterface, state: State): Promise<SafeDataDir | undefined> {
  const dataDir = await dataDirOf($, state)
  const verdict = state.dataDirVerdict ?? await checkDataDir(dataDir, {
    run: (argv, init) => $.process.run(argv, init),
    exists: path => $.fs.exists(path),
  })
  if (!verdict.isSafe) {
    if (!verdict.isInsideRepo) {
      debug($, `data folder not checked: ${verdict.reason}`) // try again next time
      return undefined
    }
    state.dataDirVerdict = verdict
    noticeOnce($, state, 'dataDir', `after-build-quiz: ${dataDir} is inside a git repo; quizzes are not saved there. Set dataDir to a folder outside any repo.`)
    return undefined
  }
  state.dataDirVerdict = verdict
  return safeDataDirOf(dataDir, verdict)
}

async function detectAfter($: EngineInterface, state: State, input: Omit<DetectInput, 'now'>) {
  try {
    const dataDir = await safeDataDir($, state)
    if (dataDir === undefined) return

    const outcome = await detectCommits({
      run: (argv, init) => $.process.run(argv, init),
      io: ioOf($),
      dataDir,
      isWindows: /^[A-Za-z]:[\\/]/.test(input.sessionCwd),
      minChangedLines: state.settings.minChangedLines,
      queueCap: state.settings.queueCap,
    }, { ...input, now: await isoNow($) })
    if (outcome.notice !== undefined) noticeOnce($, state, 'queue', outcome.notice)
    if (outcome.queue !== undefined) await refreshStatus($, state, dataDir, outcome.queue)
  } catch (error) {
    debug($, `commit detection failed: ${oneLine(error)}`)
  }
}

async function sweepAfter($: EngineInterface, state: State, sessionCwd: string) {
  try {
    const dataDir = await safeDataDir($, state)
    if (dataDir === undefined) return

    const outcome = await sweepRepos({
      run: (argv, init) => $.process.run(argv, init),
      io: ioOf($),
      exists: path => $.fs.exists(path),
      dataDir,
      isWindows: /^[A-Za-z]:[\\/]/.test(sessionCwd),
      minChangedLines: state.settings.minChangedLines,
      queueCap: state.settings.queueCap,
    }, { sessionCwd, now: await isoNow($) })
    for (const error of outcome.errors) debug($, `sweep: ${error}`)
    if (outcome.notice !== undefined) noticeOnce($, state, 'queue', outcome.notice)
    if (outcome.queue !== undefined) await refreshStatus($, state, dataDir, outcome.queue)
  } catch (error) {
    debug($, `sweep failed: ${oneLine(error)}`)
  }
}

// Pauses this session's running quiz (SPEC 7): the flag in active.json, then the status line.
// Called only after the prompt entered or the session's end step ran; it never throws.
// `endingSession` is set at session end, where the status line no longer matters.
async function pauseQuiz($: EngineInterface, state: State, endingSession?: string) {
  try {
    const dataDir = await safeDataDir($, state)
    if (dataDir === undefined) return

    const now = await isoNow($)
    const sessionId = endingSession ?? await $.session.id()
    const updated = await updateActive(ioOf($), dataDir, now, pauseIfLive(sessionId, now))
    if (updated.notice !== undefined) noticeOnce($, state, 'active', updated.notice)
    if (updated.isUnreadable !== true) state.quiz = { view: viewOf(updated.quiz, sessionId), sessionId }
    if (endingSession !== undefined) return

    const loaded = await peekQueue(ioOf($), dataDir)
    $.ui.status(statusLine(loaded.queue, state.quiz.view))
  } catch (error) {
    debug($, `quiz not paused: ${oneLine(error)}`)
  }
}

// SPEC 8: `/quiz` masks its own arguments. What runs beneath gets them blank, before anything else happens;
// only `route` sees them as typed. The answer is this hook's own and always empty, so nothing typed, and
// nothing from beneath, reaches a stored row or the model.
export async function maskQuiz(
  e: CommandRunInput,
  next: (e: CommandRunInput) => Promise<CommandRunResult>,
  route: (args: string) => void,
): Promise<CommandRunResult> {
  await next({ ...e, args: '' })
  try {
    route(e.args)
  } catch {
    // the arguments are masked and the answer stays empty; an error text could quote what was typed
  }
  return {}
}

// The mask's `.catch`, which gets the arguments as typed. It must call next first, with them blank: the engine
// drops a `.catch` that fails before its next, and hands the typed text to the hooks beneath. So wire it by
// reference, and put nothing (no use of `$`, no await) before that call.
export function maskQuizOnError(
  _$: EngineInterface,
  e: CommandRunInput,
  next: (e: CommandRunInput) => Promise<CommandRunResult>,
): Promise<CommandRunResult> {
  return next({ ...e, args: '' })
}

// What `/quiz` says until the quiz steps are wired: a fixed text, never anything typed. The reserved
// subcommands read the same with or without a surface.
function quizNotice(state: State, args: string): string {
  const { kind } = parseArgs(args, state.settings.devMode)
  if (kind === 'stats') return NOTICES.statsLater
  if (kind === 'calibrate') return NOTICES.calibrateLater
  if (!state.isInteractive) return kind === 'answer' ? NOTICES.noSurfaceAnswer : NOTICES.noSurface
  return NOTICES.notWired
}

// At session start: the command itself, and this load's row ids (named after the clock, so that a reload
// never reuses one).
async function setUpQuiz($: EngineInterface, state: State) {
  try {
    state.rows ??= makeRows(String(await $.clock.now()))
    await $.command.register({
      name: 'quiz',
      description: 'Quiz yourself on your latest commit',
      argumentHint: '[<answer> | send | skip | stats]',
    })
  } catch (error) {
    debug($, `/quiz not registered: ${oneLine(error)}`)
  }
}

async function watch<R>($: EngineInterface, state: State, command: string, isBackground: boolean, run: () => Promise<R>): Promise<R> {
  const parsed = isBackground ? undefined : parseCommit(command)
  if (parsed === undefined) return run()
  const before = {
    command: parsed,
    trackedCwd: state.trackedCwd,
    sessionCwd: await $.session.cwd(),
    startedAt: await $.clock.now(),
  }
  const ran = await run()
  $.clock.after(0, () => {
    void state.line(() => detectAfter($, state, before))
  })
  return ran
}

// How this session sees the quiz in active.json. Reading only; no view when the file could not be read,
// and neither when the session id could not.
async function readQuizView($: EngineInterface, state: State, dataDir: string): Promise<{ sessionId?: string; view?: QuizView }> {
  try {
    const peeked = await peekActive(ioOf($), dataDir)
    if (peeked.notice !== undefined) noticeOnce($, state, 'active-read', peeked.notice)
    const sessionId = await $.session.id()
    return peeked.isUnreadable === true ? { sessionId } : { sessionId, view: viewOf(peeked.quiz, sessionId) }
  } catch (error) {
    debug($, `active quiz not read: ${oneLine(error)}`)
    return {}
  }
}

// After a commit or a sweep, on the line: the quiz as it is now. A failed read keeps the view this
// session had: reading it as no quiz would stop a running quiz from pausing.
async function refreshStatus($: EngineInterface, state: State, dataDir: string, queue: Queue) {
  const { sessionId, view } = await readQuizView($, state, dataDir)
  if (view !== undefined) state.quiz = { view, sessionId }
  $.ui.status(statusLine(queue, state.quiz.view))
}

// The status line reads the queue file and active.json only: no git, no model, no writes.
// A failed read keeps the view only for the session it was seen in; any other session starts with no quiz.
async function showStatus($: EngineInterface, state: State) {
  try {
    const dataDir = await dataDirOf($, state)
    const loaded = await peekQueue(ioOf($), dataDir)
    if (loaded.notice !== undefined) noticeOnce($, state, 'queue', loaded.notice)
    const { sessionId, view } = await readQuizView($, state, dataDir)
    const isSameSession = sessionId !== undefined && sessionId === state.quiz.sessionId
    state.quiz = { view: view ?? (isSameSession ? state.quiz.view : 'none'), sessionId }
    $.ui.status(statusLine(loaded.queue, state.quiz.view))
  } catch (error) {
    debug($, `status line not set: ${oneLine(error)}`)
  }
}

export const register: Register = (on, options) => {
  const state: State = {
    settings: readSettings(options),
    trackedCwd: undefined,
    line: makeLine(),
    dataDirVerdict: undefined,
    shownOnce: new Set(),
    quiz: { view: 'none', sessionId: undefined },
    isInteractive: false,
    rows: undefined,
  }

  on('tool.call', { tool: 'Bash' }, ($, e, next) =>
    watch($, state, e.command, e.run_in_background === true, () => next(e)),
  ).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'PowerShell' }, ($, e, next) =>
    watch($, state, e.command, e.run_in_background === true, () => next(e)),
  ).catch(($, e, next) => next(e))

  on('classic.CwdChanged', ($, e, next) => {
    state.trackedCwd = e.new_cwd
    return next(e)
  }).catch(($, e, next) => next(e))

  // The status from the queue file first; the catch-up sweep after, on a timer,
  // on the same one-at-a-time line as commit detections.
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    state.isInteractive = e.isInteractive
    await setUpQuiz($, state)
    await showStatus($, state)
    const sessionCwd = e.cwd
    $.clock.after(0, () => {
      void state.line(() => sweepAfter($, state, sessionCwd))
    })
    return started
  }).catch(($, e, next) => next(e))

  // `/quiz`. The mask is registered first, so it is the outermost of the two; the hook beneath it answers
  // the run, so that it never reaches core.
  on('command.run', { command: 'quiz' }, ($, e, next) =>
    maskQuiz(e, next, args => $.ui.log(quizNotice(state, args))),
  ).catch(maskQuizOnError)
  on('command.run', { command: 'quiz' }, () => ({}))

  // SPEC 8: this load's own rows are drawn here; any other row goes on untouched.
  on('ui.render', { component: 'Placed' }, ($, e, next) => {
    const lines = state.rows?.linesOf(e.props)
    return lines === undefined ? next(e) : drawRow($.ui.resolve(e), lines)
  }).catch(($, e, next) => next(e))

  // SPEC 7: a prompt from the person, other than /quiz, pauses the running quiz. The prompt goes
  // down first and comes back exactly as the engine answered it; the pause is recorded afterwards,
  // on a timer. With no running quiz in this session, this costs one comparison and no I/O.
  on('prompt.submit', async ($, e, next) => {
    const entered = await next(e)
    try {
      if (state.quiz.view === 'live' && entered.drop === undefined && isPausingPrompt(e)) {
        $.clock.after(0, () => {
          void state.line(() => pauseQuiz($, state))
        })
      }
    } catch {
      // the prompt has entered: nothing here may change that
    }
    return entered
  }).catch(($, e, next) => next(e))

  // Session end pauses it too, after the engine's own end step and inside its short budget. If the
  // write does not make it, the quiz still loads as paused in every other session (its session id).
  on('session.end', async ($, e, next) => {
    const ended = await next(e)
    try {
      if (state.quiz.view === 'live') {
        await state.line(() => pauseQuiz($, state, e.sessionId))
      }
    } catch {
      // the session has ended: nothing here may change that
    }
    return ended
  }).catch(($, e, next) => next(e))
}
