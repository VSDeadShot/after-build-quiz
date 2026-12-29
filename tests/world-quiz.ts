// Test helper (not a test file): the world of world.ts with a real commit to be quizzed on, for the tests that
// drive /quiz through the wiring (3i4b). It adds a model whose every call waits until the test answers it, the
// log folder's listing, the text of the placed rows, and a record of every wait asked of the clock: how long,
// and whether it is still waiting, fired or was cancelled. The clock is the mock one: nothing here really waits.
import { expect, mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { CommandRunResult, ModelCompleteInput, ModelCompleteResult, On, PromptSubmitInput } from 'claude-code'

import type { ActiveQuestion, ActiveQuiz } from '../hooks/active.ts'
import type { LogEntry } from '../hooks/log.ts'
import { emptyQueue, saveQueue } from '../hooks/queue.ts'
import type { Queue, QueueEntry } from '../hooks/queue.ts'
import { drawRow } from '../hooks/rows.tsx'
import { commit, makeRepo } from './fake-git.ts'
import { answered } from './fake-model.ts'
import { ACTIVE, fileText, quizOf } from './quiz-fixture.ts'
import { DATA, OLD, pendingEntry, QUEUE, world } from './world.ts'

export const ME = 'after-build-quiz'
export const INTERACTIVE = { cwd: 'C:\\work\\foo', surface: 'terminal', isInteractive: true } as const
export const HEADLESS = { cwd: 'C:\\work\\foo', surface: null, isInteractive: false } as const
export const TOP = 'C:/work/foo'

// One model call is given up this long after it was made: its own 180 s timeout and 5 s more (approved 2026-12-28).
export const GIVE_UP = 185_000

// src/upload.ts: line 7 removed, lines 7-8 added; citable: 6-9 and -7.
const PATCH = 'diff --git a/src/upload.ts b/src/upload.ts\nindex 1111111..2222222 100644\n--- a/src/upload.ts\n+++ b/src/upload.ts\n' +
  '@@ -6,3 +6,4 @@\n const id = newId()\n-send(body)\n+send(body, { id })\n+retry(() => send(body, { id }))\n return id\n'

// What the model writes. Every private string starts with CANARY.
export const QUESTIONS: ActiveQuestion[] = [
  {
    qtype: 'why', concept: 'idempotency-retries',
    question: 'CANARY-Q1 Why does the retry at src/upload.ts:8 pass the same request id?',
    keyPoints: ['CANARY-KP1 a replayed write must not apply twice', 'CANARY-KP2 the server spots a repeat by its id'],
    codeRefs: ['src/upload.ts:8'],
  },
  {
    qtype: 'concept', concept: 'networking-http',
    question: 'CANARY-Q2 What property must an operation have before it is safe to retry?',
    keyPoints: ['CANARY-KP3 applying it twice equals applying it once', 'CANARY-KP4 a network failure hides whether it ran'],
    codeRefs: ['src/upload.ts:7', 'src/upload.ts:-7'],
  },
  {
    qtype: 'explain', concept: 'error-handling',
    question: 'CANARY-Q3 Explain this commit to an interviewer: what changed and why does it matter?',
    keyPoints: ['CANARY-KP5 uploads that fail are retried', 'CANARY-KP6 the id keeps a retry from duplicating'],
    codeRefs: ['src/upload.ts:6', 'src/upload.ts:9'],
  },
]
export const generated = (questions: ActiveQuestion[] = QUESTIONS) => JSON.stringify({ questions })

// Complete sentences, so the cut-off check lets them through.
export const ANSWERS = [
  'CANARY-A1 the first request may have been applied already.',
  'CANARY-A2 it must be idempotent.',
  'CANARY-A3 failed uploads are now sent again with one id.',
] as const

// A grader reply the checks accept: 1 (the first key point covered by the whole answer) or 0 (none).
export const graded = (score: 0 | 1, answer: string, gap: string) => JSON.stringify({
  keyPoints: [
    score === 1 ? { index: 1, verdict: 'covered', evidence: answer } : { index: 1, verdict: 'missing', evidence: '' },
    { index: 2, verdict: 'missing', evidence: '' },
  ],
  gap: `${gap} (src/upload.ts:8)`,
})
// Well-formed, but it fails the checks: the quote is not in the answer.
export const REJECTED = JSON.stringify({
  keyPoints: [{ index: 1, verdict: 'covered', evidence: 'words nobody typed' }, { index: 2, verdict: 'missing', evidence: '' }],
  gap: 'CANARY-REJECTED see src/upload.ts:8',
})

export type ModelCall = {
  request: ModelCompleteInput
  at: number // the clock when it was made
  answer: (text: string) => void
  give: (result: ModelCompleteResult) => void
  fail: (message: string) => void
}
export type Wait = { ms: number; at: number; state: 'waiting' | 'fired' | 'cancelled' }

export type Options = {
  quiz?: Partial<ActiveQuiz> | null // a quiz on the commit, already on disk; left out or null: none
  others?: QueueEntry[] // more pending commits, besides the quiz's own
  startAt?: string // the clock before the session starts
  onTool?: (repo: ReturnType<typeof makeRepo>) => void
}

export const quizWorld = async (on: On, options: Options = {}) => {
  // The mock clock's own hooks, wrapped to record each wait: a cancelled one aborts its dispatch.
  const waits: Wait[] = []
  const clockNow = { read: () => 0 }
  const recording = ((event: string, ...rest: unknown[]) => {
    const register = on as unknown as (...args: unknown[]) => unknown
    if (event !== 'clock.after' && event !== 'clock.sleep') return register(event, ...rest)
    const hook = rest.pop() as (...args: unknown[]) => unknown
    return register(event, ...rest, async ($: unknown, e: { ms: number }, next: unknown) => {
      const wait: Wait = { ms: e.ms, at: clockNow.read(), state: 'waiting' }
      waits.push(wait)
      try {
        const done = await hook($, e, next)
        wait.state = 'fired'
        return done
      } catch (error) {
        wait.state = 'cancelled'
        throw error
      }
    })
  }) as unknown as On

  const repo = makeRepo(TOP)
  const made = commit(repo, {
    subject: 'Retry uploads', committedAt: OLD, patch: PATCH,
    blobs: { 'src/upload.ts': 'a\nb\nc\nd\ne\nconst id = newId()\nsend(body, { id })\nretry(() => send(body, { id }))\nreturn id\n' },
  })
  const w = world(recording, [repo], { onTool: () => { options.onTool?.(repo) } })
  clockNow.read = w.clock.now

  const calls: ModelCall[] = []
  on('model.complete', ($, e) => new Promise<{ value: ModelCompleteResult }>((resolve, reject) => {
    calls.push({
      request: e,
      at: w.clock.now(),
      answer: text => resolve({ value: answered(text) }),
      give: result => resolve({ value: result }),
      fail: message => reject(new Error(message)),
    })
  }))
  on('fs.list', ($, e) => {
    const folder = `${e.path.replace(/\\/g, '/')}/`
    return {
      value: [...w.fs.store.keys()]
        .filter(path => path.startsWith(folder) && !path.slice(folder.length).includes('/'))
        .map(path => ({ name: path.slice(folder.length), kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })),
    }
  })
  const session = mock.session(on) // every row appended to a conversation
  // beneath every plugin: a row nobody drew
  on('ui.render', { component: 'Placed' }, ($, e) => drawRow($.ui.resolve(e), ['(not drawn)']))

  const entry: QueueEntry = { ...pendingEntry(made.hash), subject: 'Retry uploads' }
  const quizCommit = { repo: TOP, repoName: 'foo', hash: made.hash, subject: 'Retry uploads' }
  await saveQueue(w.fs.io, DATA, {
    ...emptyQueue(), pending: [entry, ...(options.others ?? [])], lastSeen: { [`${TOP}::main`]: made.hash },
  })
  if (options.quiz !== undefined && options.quiz !== null) {
    w.fs.store.set(ACTIVE, fileText(quizOf({ commit: quizCommit, questions: QUESTIONS, current: 0, ...options.quiz })))
  }
  if (options.startAt !== undefined) await w.clock.set(Date.parse(options.startAt))

  const shown = (from = 0) => w.logs.slice(from).filter(log => log.to !== 'debug').map(log => log.text)
  const active = (): ActiveQuiz | null | undefined => {
    const text = w.fs.store.get(ACTIVE)
    return text === undefined ? undefined : (JSON.parse(text) as { quiz: ActiveQuiz | null }).quiz
  }
  const logged = (): (LogEntry & { file: string })[] => [...w.fs.store.entries()]
    .filter(([path]) => /\/log\/[^/]+\.jsonl$/.test(path))
    .flatMap(([path, text]) => text.split('\n').filter(line => line !== '')
      .map(line => ({ ...(JSON.parse(line) as LogEntry), file: path.slice(path.lastIndexOf('/') + 1) })))
  const queue = (): Queue => JSON.parse(w.fs.store.get(QUEUE)!) as Queue

  const start = async ($: Engine, how: typeof INTERACTIVE | typeof HEADLESS = INTERACTIVE) => {
    await $.session.start(how)
    await w.settle()
  }
  // `/quiz <args>` typed: what it had answered once everything that can run without a reply or the clock had
  // run (undefined: it was still waiting), and the notices and rows it brought by then.
  const typed = async ($: Engine, args: string) => {
    const logsBefore = w.logs.length
    const rowsBefore = w.placed.length
    const box: { answered?: CommandRunResult } = {}
    void $.command.run({
      command: 'quiz', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
    }).then(result => { box.answered = result }, () => {})
    await w.settle()
    return { answered: box.answered, notices: shown(logsBefore), rowIds: w.placed.slice(rowsBefore) }
  }
  const prompted = async ($: Engine, text: string) => {
    const input: PromptSubmitInput = { text, wait: false, origin: { kind: 'composer' } }
    const entered = await $.prompt.submit(input)
    await w.settle()
    return entered
  }
  // The lines this plugin draws for each placed row, in the order placed.
  const rows = async ($: Engine): Promise<string[]> => {
    const texts: string[] = []
    for (const id of w.placed) {
      const ui = await $.ui.mount({ plugin: ME, surface: 'terminal', component: 'Placed', props: { id, plugin: ME } })
      texts.push((await ui.findAll({ type: 'Text' })).map(found => found.text).join('\n'))
    }
    return texts
  }
  const call = (n: number): ModelCall => {
    expect(calls.length >= n).toBe(true) // red: the model has not been called
    return calls[n - 1]!
  }
  // The n-th model call (from 1) answers now, and all that follows from it runs.
  const reply = async (n: number, text: string) => {
    call(n).answer(text)
    await w.settle()
  }

  return {
    ...w, repo, session, hash: made.hash, calls, call, reply, waits, shown, active, logged, queue, start, typed, prompted, rows,
    giveUps: () => waits.filter(wait => wait.ms === GIVE_UP).map(wait => wait.state),
  }
}

export type QuizWorld = Awaited<ReturnType<typeof quizWorld>>
