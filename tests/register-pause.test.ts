import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PromptOrigin, PromptSubmitInput } from 'claude-code'

import type { ActiveFile, ActiveQuiz } from '../hooks/active.ts'
import { emptyQueue, saveQueue } from '../hooks/queue.ts'
import { register } from '../hooks/register.ts'
import { commit, makeRepo } from './fake-git.ts'
import { ACTIVE, ACTIVE_TMP, CANARY, DRAFT, fileText, HASH, quizOf, UNSENT } from './quiz-fixture.ts'
import { DATA, OLD, pendingEntry, SESSION, STARTED, world } from './world.ts'

type World = ReturnType<typeof world>

const START = { cwd: 'C:\\work\\foo', surface: 'terminal', isInteractive: true } as const
const END = { reason: 'prompt_input_exit', sessionId: SESSION, resume: { id: SESSION } } as const
const PAUSED_AT = new Date(STARTED).toISOString()
const PAUSED = 'quiz paused · /quiz to resume'

const prompt = (text: string, origin: PromptOrigin = { kind: 'composer' }, extra: Partial<PromptSubmitInput> = {}): PromptSubmitInput =>
  ({ text, wait: false, origin, ...extra })

const seedQuiz = (w: World, quiz: ActiveQuiz | null, seq = 1) => { w.fs.store.set(ACTIVE, fileText(quiz, seq)) }
const seedPending = (w: World, count: number) =>
  saveQueue(w.fs.io, DATA, {
    ...emptyQueue(),
    pending: [pendingEntry(HASH), ...Array.from({ length: count - 1 }, (_, index) => pendingEntry(String(index).repeat(40)))],
  })
const activeOf = (w: World): ActiveFile => JSON.parse(w.fs.store.get(ACTIVE)!)
const activeWrites = (w: World) => w.fs.writes.filter(path => path.includes('/active'))
const shown = (w: World) => w.logs.filter(log => log.to !== 'debug')

// a session that starts with its own quiz running (what /quiz leaves behind, from 3i on)
const startLive = async ($: Engine, w: World, quiz = quizOf()) => {
  seedQuiz(w, quiz)
  await $.session.start(START)
  await w.settle()
}

describe('prompt.submit: a prompt from the person pauses the running quiz', () => {
  test('the prompt passes unchanged; the pause is written only after it entered and the timer; the status says paused', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w)
    const sent = prompt('fix the login bug')

    const entered = await $.prompt.submit(sent)

    expect(entered).toEqual({ text: 'fix the login bug' })
    expect(w.prompts).toEqual([sent])
    expect(activeOf(w).quiz!.isPaused).toBe(false)
    expect(activeWrites(w)).toEqual([])

    await w.settle()

    expect(activeOf(w)).toEqual({ version: 1, seq: 2, quiz: quizOf({ isPaused: true, pausedAt: PAUSED_AT }) })
    expect(activeWrites(w)).toEqual([ACTIVE_TMP, ACTIVE])
    expect(w.statuses.at(-1)).toBe(PAUSED)
    expect(shown(w)).toEqual([])
  })

  test('once paused, later prompts cost nothing: no file access, no git, no status change', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    await $.prompt.submit(prompt('first'))
    await w.settle()
    const mark = w.order.length
    const statuses = w.statuses.length

    await $.prompt.submit(prompt('second'))
    await w.settle()

    expect(w.order.slice(mark)).toEqual(['prompt'])
    expect(w.statuses.length).toBe(statuses)
    expect(activeOf(w).seq).toBe(2)
  })

  test('pause mid-draft: only the flag and the time change; the held draft is kept exactly', async ($, on) => {
    const w = world(on, [])
    await startLive($, w, quizOf({ held: DRAFT }))
    await $.prompt.submit(prompt('what does this error mean?'))
    await w.settle()
    expect(activeOf(w).quiz).toEqual(quizOf({ held: DRAFT, isPaused: true, pausedAt: PAUSED_AT }))
  })

  test('pause after an answer the grader never saw: the unsent answer and its attempt id are kept', async ($, on) => {
    const w = world(on, [])
    const attempt = { id: 'attempt-7', date: '2026-10-10T08:29:00.000Z' }
    await startLive($, w, quizOf({ held: UNSENT, attempt }))
    await $.prompt.submit(prompt('carry on with the refactor'))
    await w.settle()
    expect(activeOf(w).quiz).toEqual(quizOf({ held: UNSENT, attempt, isPaused: true, pausedAt: PAUSED_AT }))
  })

  for (const origin of [{ kind: 'bridge' }, { kind: 'sdk' }, { kind: 'slack-ping' }] as PromptOrigin[]) {
    test(`a prompt from ${origin.kind} pauses too`, async ($, on) => {
      const w = world(on, [])
      await startLive($, w)
      await $.prompt.submit(prompt('hello', origin))
      await w.settle()
      expect(activeOf(w).quiz!.isPaused).toBe(true)
    })
  }

  test('a skill command from the person pauses', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    await $.prompt.submit(prompt('/simplify', { kind: 'composer' }, { command: { name: 'simplify', args: '' } }))
    await w.settle()
    expect(activeOf(w).quiz!.isPaused).toBe(true)
  })
})

describe('prompt.submit: what does not pause', () => {
  const stays = async ($: Engine, w: World, sent: PromptSubmitInput) => {
    const before = w.fs.store.get(ACTIVE)
    const statuses = w.statuses.length
    const mark = w.order.length
    const entered = await $.prompt.submit(sent)
    await w.settle()
    expect(w.fs.store.get(ACTIVE)).toBe(before)
    expect(activeWrites(w)).toEqual([])
    expect(w.statuses.length).toBe(statuses)
    expect(w.order.slice(mark)).toEqual(['prompt'])
    return entered
  }

  for (const [name, seed] of [
    ['no active.json at all', undefined],
    ['an active.json with no quiz', null],
    ['a quiz this session already paused', quizOf({ isPaused: true, pausedAt: OLD })],
    ["another session's running quiz", quizOf({ sessionId: 'another-session' })],
  ] as const) {
    test(`with ${name}, a prompt is a no-op: no file access, no git, no status change, nothing created`, async ($, on) => {
      const w = world(on, [])
      if (seed !== undefined) seedQuiz(w, seed)
      await $.session.start(START)
      await w.settle()
      const files = [...w.fs.store.keys()].sort()

      const entered = await stays($, w, prompt('fix the login bug'))

      expect(entered).toEqual({ text: 'fix the login bug' })
      expect([...w.fs.store.keys()].sort()).toEqual(files)
    })
  }

  for (const sent of [
    prompt('/quiz'),
    prompt('/quiz the delay doubles so the server can recover.'),
    prompt('/quiz skip'),
    prompt('', { kind: 'composer' }, { command: { name: 'quiz', args: '' } }),
  ]) {
    test(`/quiz does not pause the quiz: ${JSON.stringify(sent.command?.name ?? sent.text)}`, async ($, on) => {
      const w = world(on, [])
      await startLive($, w)
      await stays($, w, sent)
    })
  }

  for (const origin of [
    { kind: 'plugin', name: 'other-plugin' }, { kind: 'plugin', name: 'other-plugin', asUser: true }, { kind: 'peer' },
    { kind: 'peer-send-message' }, { kind: 'task-notification' }, { kind: 'scheduled-trigger' },
    { kind: 'channel', server: 'slack' }, { kind: 'auto-continuation' }, { kind: 'unclassified' },
  ] as PromptOrigin[]) {
    const label = origin.kind === 'plugin' && origin.asUser === true ? 'plugin (asUser)' : origin.kind
    test(`a prompt that is not the person's does not pause: ${label}`, async ($, on) => {
      const w = world(on, [])
      await startLive($, w)
      await stays($, w, prompt('a message', origin))
    })
  }

  test('a prompt the person does not see as typed (isMeta) does not pause', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    await stays($, w, prompt('continue', { kind: 'composer' }, { isMeta: true }))
  })

  test('a built-in that starts no model turn does not pause, even if a prompt event is raised for it', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    await stays($, w, prompt('/help', { kind: 'composer' }, { command: { name: 'help', args: '' } }))
  })

  test('a prompt that was refused beneath never entered, so it does not pause; the refusal comes back as it is', async ($, on) => {
    const w = world(on, [], { dropPrompts: 'blocked by a settings hook' })
    await startLive($, w)
    const entered = await stays($, w, prompt('fix the login bug'))
    expect(entered).toEqual({ drop: 'blocked by a settings hook' })
  })

  test('no tool guard: a tool call never pauses the quiz', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    const statuses = w.statuses.length

    await $.tool.call({ tool: 'Bash', command: 'npm test' })
    await $.tool.call({ tool: 'PowerShell', command: 'Get-ChildItem' })
    await w.settle()

    expect(activeOf(w).quiz!.isPaused).toBe(false)
    expect(activeWrites(w)).toEqual([])
    expect(w.statuses.length).toBe(statuses)
  })

  test('the plugin hooks these events and no others: only a prompt or a session end can pause', () => {
    const events: string[] = []
    const recorder = ((event: string) => {
      events.push(event)
      return { catch: () => undefined }
    }) as unknown as On
    register(recorder, {})
    // 3i4a: /quiz adds its mask and its answer (command.run) and the drawing of its own rows (ui.render); neither pauses
    expect(events.sort()).toEqual([
      'classic.CwdChanged', 'command.run', 'command.run', 'prompt.submit', 'session.end', 'session.start',
      'tool.call', 'tool.call', 'ui.render',
    ])
  })
})

describe('prompt.submit: never gates', () => {
  test('the file system failing: the prompt enters once, unchanged; nothing is thrown; one notice says the file could not be read', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    w.breakFs()
    const sent = prompt('fix the login bug')

    const entered = await $.prompt.submit(sent)
    await w.settle()
    await $.prompt.submit(prompt('and again'))
    await w.settle()

    expect(entered).toEqual({ text: 'fix the login bug' })
    expect(w.prompts[0]).toEqual(sent)
    expect(w.prompts.length).toBe(2)
    expect(shown(w).length).toBe(1)
    expect(shown(w)[0]!.text.startsWith('after-build-quiz: could not read active.json (')).toBe(true)
  })

  test('the session id failing: the prompt still enters once, unchanged', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    w.breakSessionId()
    const sent = prompt('fix the login bug')

    const entered = await $.prompt.submit(sent)
    await w.settle()

    expect(entered).toEqual({ text: 'fix the login bug' })
    expect(w.prompts).toEqual([sent])
    expect(shown(w)).toEqual([])
  })

  test('git failing (the data folder cannot be checked): nothing is written, the prompt is untouched', async ($, on) => {
    const w = world(on, [])
    seedQuiz(w, quizOf())
    w.breakGit()
    await $.session.start(START)
    await w.settle()

    const entered = await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()

    expect(entered).toEqual({ text: 'fix the login bug' })
    expect(w.fs.writes).toEqual([])
  })

  test('a data folder inside a repo: nothing is written there, on a prompt or at session end', async ($, on) => {
    const w = world(on, [makeRepo('C:/Users/someone')])
    await startLive($, w)

    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    await $.session.end(END)

    expect(w.fs.writes).toEqual([])
    expect(shown(w).length).toBe(1)
  })
})

describe('session.end pauses the running quiz', () => {
  for (const reason of ['prompt_input_exit', 'clear', 'resume', 'logout', 'other'] as const) {
    test(`reason ${reason}: the pause is on disk when the hook returns, and the end step ran once, unchanged`, async ($, on) => {
      const w = world(on, [])
      await startLive($, w, quizOf({ held: DRAFT }))

      const ended = await $.session.end({ ...END, reason })

      expect(ended).toEqual({ sessionId: SESSION })
      expect(w.endRuns()).toBe(1)
      expect(activeOf(w).quiz).toEqual(quizOf({ held: DRAFT, isPaused: true, pausedAt: PAUSED_AT }))
    })
  }

  test('the pause is written after the end step, not before it', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    const mark = w.order.length

    await $.session.end(END)

    expect(w.order.slice(mark)[0]).toBe('end')
    expect(activeWrites(w)).toEqual([ACTIVE_TMP, ACTIVE])
  })

  test('with no running quiz, session end touches no file', async ($, on) => {
    const w = world(on, [])
    seedQuiz(w, quizOf({ sessionId: 'another-session' }))
    await $.session.start(START)
    await w.settle()
    const mark = w.order.length

    await $.session.end(END)

    expect(w.order.slice(mark)).toEqual(['end'])
  })

  test('a quiz a prompt already paused is not written again at session end', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()

    await $.session.end(END)

    expect(activeOf(w).seq).toBe(2)
  })

  test('the file system failing: the session still ends, once, with nothing thrown', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    w.breakFs()

    const ended = await $.session.end(END)

    expect(ended).toEqual({ sessionId: SESSION })
    expect(w.endRuns()).toBe(1)
    expect(shown(w).every(log => log.text.startsWith('after-build-quiz: could not read active.json ('))).toBe(true)
    expect(shown(w).length <= 1).toBe(true)
  })
})

describe('session.start: resume after a restart', () => {
  test('a quiz paused before the restart shows as paused; nothing is written', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    seedQuiz(w, quizOf({ isPaused: true, pausedAt: OLD }))

    await $.session.start(START)

    expect(w.statuses).toEqual([PAUSED])
    expect(activeWrites(w)).toEqual([])
  })

  test('a quiz left running by another session loads as paused, without a write', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    seedQuiz(w, quizOf({ sessionId: 'another-session' }))

    await $.session.start(START)
    await w.settle()

    expect(w.statuses.at(-1)).toBe(PAUSED)
    expect(w.fs.store.get(ACTIVE)).toBe(fileText(quizOf({ sessionId: 'another-session' })))
    expect(activeWrites(w)).toEqual([])
  })

  test('with more than one commit pending, the paused status carries the count', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 3)
    seedQuiz(w, quizOf({ isPaused: true, pausedAt: OLD }))

    await $.session.start(START)

    expect(w.statuses).toEqual([`${PAUSED} · 3 pending`])
  })

  test("this session's own quiz left unpaused (no session end ran) loads as running; the next prompt pauses it", async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w)
    expect(w.statuses.at(-1)).toBe('1 quiz pending')

    await $.prompt.submit(prompt('where was I?'))
    await w.settle()

    expect(w.statuses.at(-1)).toBe(PAUSED)
  })

  test('the newer .tmp copy is the one read at start', async ($, on) => {
    const w = world(on, [])
    seedQuiz(w, quizOf(), 1)
    w.fs.store.set(ACTIVE_TMP, fileText(quizOf({ isPaused: true, pausedAt: OLD }), 2))

    await $.session.start(START)

    expect(w.statuses).toEqual([PAUSED])
  })

  test('the paused status survives a commit made later in the session, with the new count', async ($, on) => {
    const repo = makeRepo('C:/work/foo')
    const base = commit(repo, { committedAt: OLD })
    const w = world(on, [repo], { onTool: () => { commit(repo) } })
    await saveQueue(w.fs.io, DATA, {
      ...emptyQueue(),
      pending: [pendingEntry(HASH)],
      lastSeen: { 'C:/work/foo::main': base.hash },
    })
    seedQuiz(w, quizOf({ isPaused: true, pausedAt: OLD }))
    await $.session.start(START)
    await w.settle()

    await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add a"' })
    await w.settle()

    expect(w.statuses.at(-1)).toBe(`${PAUSED} · 2 pending`)
  })
})

// REVIEW NIT 1: another session may finish, skip, start or take over the quiz, so the status after a commit
// or a sweep comes from active.json as it is now. A read that fails keeps the view this session had.
describe('the status after a commit or a sweep: the quiz as it is now', () => {
  const ELSEWHERE = quizOf({ sessionId: 'another-session' })
  const PAUSED_HERE = quizOf({ isPaused: true, pausedAt: OLD })

  // one commit pending, and every tool call makes another
  const inRepo = async (on: On) => {
    const repo = makeRepo('C:/work/foo')
    const base = commit(repo, { committedAt: OLD })
    const w = world(on, [repo], { onTool: () => { commit(repo) } })
    await saveQueue(w.fs.io, DATA, {
      ...emptyQueue(), pending: [pendingEntry(HASH)], lastSeen: { 'C:/work/foo::main': base.hash },
    })
    return w
  }
  const start = async ($: Engine, w: World, quiz?: ActiveQuiz) => {
    if (quiz !== undefined) seedQuiz(w, quiz)
    await $.session.start(START)
    await w.settle()
  }
  const commitHere = async ($: Engine, w: World) => {
    await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add a"' })
    await w.settle()
  }
  const noIoPrompt = async ($: Engine, w: World) => {
    const mark = w.order.length
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    expect(w.order.slice(mark)).toEqual(['prompt'])
  }

  test('commit: a paused quiz another session has finished is gone from the status; nothing is written to active.json', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, PAUSED_HERE)
    expect(w.statuses.at(-1)).toBe(PAUSED)

    seedQuiz(w, null, 2)
    await commitHere($, w)

    expect(w.statuses.at(-1)).toBe('2 quizzes pending')
    expect(activeWrites(w)).toEqual([])
  })

  test('commit: a quiz another session has started shows as paused', async ($, on) => {
    const w = await inRepo(on)
    await start($, w)
    expect(w.statuses.at(-1)).toBe('1 quiz pending')

    seedQuiz(w, ELSEWHERE)
    await commitHere($, w)

    expect(w.statuses.at(-1)).toBe(`${PAUSED} · 2 pending`)
  })

  test('commit: a running quiz another session has taken over shows as paused, and later prompts cost no I/O', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, quizOf())

    seedQuiz(w, ELSEWHERE, 2)
    await commitHere($, w)

    expect(w.statuses.at(-1)).toBe(`${PAUSED} · 2 pending`)
    await noIoPrompt($, w)
    expect(activeOf(w).quiz).toEqual(ELSEWHERE)
  })

  test("commit: a file that could not be read at start, but can be now: this session's running quiz is seen, and the next prompt pauses it", async ($, on) => {
    const w = await inRepo(on)
    seedQuiz(w, quizOf())
    w.fs.makeUnreadable(ACTIVE)
    await start($, w)

    w.fs.makeReadable(ACTIVE)
    await commitHere($, w)
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()

    expect(activeOf(w).quiz!.isPaused).toBe(true)
    expect(w.statuses.at(-1)).toBe(`${PAUSED} · 2 pending`)
  })

  test('commit: a running quiz whose file cannot be read stays running: the next prompt still pauses it', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, quizOf())

    w.fs.makeUnreadable(ACTIVE)
    await commitHere($, w)
    expect(w.statuses.at(-1)).toBe('2 quizzes pending')

    w.fs.makeReadable(ACTIVE)
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    expect(activeOf(w).quiz!.isPaused).toBe(true)
  })

  test('commit: a paused quiz whose file cannot be read stays paused in the status', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, PAUSED_HERE)
    w.fs.makeUnreadable(ACTIVE)
    await commitHere($, w)
    expect(w.statuses.at(-1)).toBe(`${PAUSED} · 2 pending`)
  })

  test('commit: the session id failing keeps a running quiz running: session end still pauses it', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, quizOf())
    w.breakSessionId()
    await commitHere($, w)
    expect(w.statuses.at(-1)).toBe('2 quizzes pending')
    await $.session.end(END)
    expect(activeOf(w).quiz!.isPaused).toBe(true)
  })

  test('commit: a file that cannot be read twice gives one notice; both commits are queued and nothing is written to it', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, quizOf({ held: DRAFT }))
    w.fs.makeUnreadable(ACTIVE)
    await commitHere($, w)
    await commitHere($, w)

    expect(w.statuses.at(-1)).toBe('3 quizzes pending')
    expect(shown(w).length).toBe(1)
    expect(shown(w)[0]!.text.startsWith('after-build-quiz: could not read active.json (')).toBe(true)
    expect(JSON.stringify({ logs: w.logs, statuses: w.statuses })).not.toContain(CANARY)
    expect(activeWrites(w)).toEqual([])
  })

  test('commit: a corrupt file was read, so it is no quiz: one notice that never quotes it, the file as it was, no I/O on the next prompt', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, quizOf())
    const corrupt = `{"version":1,"seq":5,"quiz":{"held":{"kind":"draft","text":"${CANARY}-DRAFT cut off he`
    w.fs.store.set(ACTIVE, corrupt)
    await commitHere($, w)

    expect(w.statuses.at(-1)).toBe('2 quizzes pending')
    expect(shown(w).map(log => log.text)).toEqual(['after-build-quiz: active.json is corrupt; it will be copied aside at the next /quiz'])
    await noIoPrompt($, w)
    expect(w.fs.store.get(ACTIVE)).toBe(corrupt)
    expect(JSON.stringify({ logs: w.logs, statuses: w.statuses })).not.toContain(CANARY)
  })

  test('a command that is not a commit reads nothing', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, quizOf())
    const touched = w.touched.length
    await $.tool.call({ tool: 'Bash', command: 'npm test' })
    await w.settle()
    expect(w.touched.length).toBe(touched)
  })

  test('sweep: a paused quiz another session finishes before the sweep ends is gone from the status', async ($, on) => {
    const w = await inRepo(on)
    seedQuiz(w, PAUSED_HERE)
    await $.session.start(START)
    expect(w.statuses).toEqual([PAUSED])

    seedQuiz(w, null, 2)
    await w.settle()

    expect(w.statuses.at(-1)).toBe('1 quiz pending')
    expect(activeWrites(w)).toEqual([])
  })

  test('sweep: a quiz another session starts before the sweep ends shows as paused', async ($, on) => {
    const w = await inRepo(on)
    await $.session.start(START)
    expect(w.statuses).toEqual(['1 quiz pending'])

    seedQuiz(w, ELSEWHERE)
    await w.settle()

    expect(w.statuses.at(-1)).toBe(PAUSED)
  })

  test('sweep: a running quiz whose file cannot be read stays running: the next prompt still pauses it', async ($, on) => {
    const w = await inRepo(on)
    seedQuiz(w, quizOf())
    await $.session.start(START)

    w.fs.makeUnreadable(ACTIVE)
    await w.settle()
    expect(w.statuses).toEqual(['1 quiz pending', '1 quiz pending'])

    w.fs.makeReadable(ACTIVE)
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    expect(activeOf(w).quiz!.isPaused).toBe(true)
  })

  test('sweep: a paused quiz whose file cannot be read stays paused in the status', async ($, on) => {
    const w = await inRepo(on)
    seedQuiz(w, PAUSED_HERE)
    await $.session.start(START)
    w.fs.makeUnreadable(ACTIVE)
    await w.settle()
    expect(w.statuses).toEqual([PAUSED, PAUSED])
  })

  // the file work of a commit detection, the sweep and a pause runs on one line: while the step that started
  // first is stopped halfway, the pause has not begun; once it goes on, it reports first, then the pause
  const waitsFor = async ($: Engine, w: World, begin: () => Promise<unknown>, statuses: string[]) => {
    const release = w.holdRepoLookup()
    const mark = w.statuses.length
    await begin()
    await w.settle()
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    expect([w.statuses.length, activeOf(w).quiz!.isPaused]).toEqual([mark, false])

    release()
    await w.settle()
    expect(w.statuses.slice(mark)).toEqual(statuses)
    expect(activeOf(w).quiz!.isPaused).toBe(true)
  }

  test('a pause asked for while a commit is being detected waits for the detection', async ($, on) => {
    const w = await inRepo(on)
    await start($, w, quizOf())
    await waitsFor($, w, () => $.tool.call({ tool: 'Bash', command: 'git commit -m "Add a"' }), [
      '2 quizzes pending', `${PAUSED} · 2 pending`,
    ])
  })

  test('a pause asked for during the sweep waits for the sweep', async ($, on) => {
    const w = await inRepo(on)
    seedQuiz(w, quizOf())
    await $.session.start(START)
    await waitsFor($, w, async () => undefined, ['1 quiz pending', PAUSED])
  })
})

// Without this, a prompt sent while active.json cannot be read would count as "no quiz" from then on.
describe('a pause that could not read active.json: the quiz is still this session\'s', () => {
  const promptHere = async ($: Engine, w: World, text = 'fix the login bug') => {
    const entered = await $.prompt.submit(prompt(text))
    await w.settle()
    return entered
  }

  test('a prompt while the file cannot be read; once it can, the next prompt pauses the quiz', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w, quizOf({ held: DRAFT }))

    w.fs.makeUnreadable(ACTIVE)
    await promptHere($, w)
    w.fs.makeReadable(ACTIVE)
    expect(activeOf(w).quiz!.isPaused).toBe(false)
    await promptHere($, w)

    expect(activeOf(w).quiz).toEqual(quizOf({ held: DRAFT, isPaused: true, pausedAt: PAUSED_AT }))
    expect(w.statuses.at(-1)).toBe(PAUSED)
  })

  test('a prompt while the file cannot be read; once it can, session end pauses the quiz', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)

    w.fs.makeUnreadable(ACTIVE)
    await promptHere($, w)
    w.fs.makeReadable(ACTIVE)
    await $.session.end(END)

    expect(activeOf(w).quiz!.isPaused).toBe(true)
  })

  test('three prompts while it cannot be read: each enters unchanged, one notice, nothing written, the status never says paused', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w, quizOf({ held: DRAFT }))
    const writes = w.fs.writes.length

    w.fs.makeUnreadable(ACTIVE)
    const entered = [await promptHere($, w, 'one'), await promptHere($, w, 'two'), await promptHere($, w, 'three')]

    expect(entered).toEqual([{ text: 'one' }, { text: 'two' }, { text: 'three' }])
    expect(shown(w).length).toBe(1)
    expect(shown(w)[0]!.text.startsWith('after-build-quiz: could not read active.json (')).toBe(true)
    expect(w.fs.writes.length).toBe(writes)
    expect(w.statuses.every(status => status === '1 quiz pending')).toBe(true)
    expect(JSON.stringify({ logs: w.logs, statuses: w.statuses, entered })).not.toContain(CANARY)
  })

  const noMoreIo = async ($: Engine, w: World) => {
    const mark = w.order.length
    await promptHere($, w)
    expect(w.order.slice(mark)).toEqual(['prompt'])
  }

  test('a file that was read and holds no quiz (another session finished it) is no quiz: the next prompt costs no I/O', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    seedQuiz(w, null, 2)
    await promptHere($, w)
    await noMoreIo($, w)
  })

  test('a corrupt file was read, even when it cannot be copied aside: no quiz, one notice, the file as it was, no I/O on the next prompt', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    w.fs.store.set(ACTIVE, '{ broken')
    w.fs.io.write = async () => { throw new Error('EACCES') }
    await promptHere($, w)

    expect(shown(w).map(log => log.text)).toEqual([
      'after-build-quiz: active.json is corrupt and could not be copied aside; not overwriting it this session',
    ])
    expect(w.fs.store.get(ACTIVE)).toBe('{ broken')
    await noMoreIo($, w)
  })
})

// session.start runs again in the same plugin load after /clear and /resume. A view is kept over a failed
// read only for the session it was seen in.
describe('session.start again, active.json unreadable', () => {
  const OTHER = 'session-two'
  const PAUSED_HERE = quizOf({ isPaused: true, pausedAt: OLD })

  const startHere = async ($: Engine, w: World) => {
    await $.session.start(START)
    await w.settle()
  }
  const startUnreadable = async ($: Engine, w: World) => {
    w.fs.makeUnreadable(ACTIVE)
    await startHere($, w)
  }
  // the view is not visible by itself: a running quiz is one that the next prompt pauses
  const isRunningHere = async ($: Engine, w: World) => {
    w.fs.makeReadable(ACTIVE)
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    return activeOf(w).quiz!.isPaused
  }
  const costsNoIo = async ($: Engine, w: World) => {
    w.fs.makeReadable(ACTIVE)
    const mark = w.order.length
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    expect(w.order.slice(mark)).toEqual(['prompt'])
  }

  test('the same session: a running quiz stays running, and the next prompt pauses it', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w)
    await startUnreadable($, w)
    expect(w.statuses.at(-1)).toBe('1 quiz pending')
    expect(await isRunningHere($, w)).toBe(true)
  })

  test('the same session: a paused quiz stays paused in the status', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 2)
    seedQuiz(w, PAUSED_HERE)
    await startHere($, w)
    await startUnreadable($, w)
    expect(w.statuses).toEqual([`${PAUSED} · 2 pending`, `${PAUSED} · 2 pending`])
  })

  test('the same session: a quiz a prompt paused stays paused in the status', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w)
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    await startUnreadable($, w)
    expect(w.statuses.at(-1)).toBe(PAUSED)
  })

  test('the same session, ended while the file could not be read: a running quiz stays running', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    w.fs.makeUnreadable(ACTIVE)
    await $.session.end(END)
    await startHere($, w)
    expect(await isRunningHere($, w)).toBe(true)
  })

  test('the same session: a quiz first seen after a commit stays running', async ($, on) => {
    const repo = makeRepo('C:/work/foo')
    const base = commit(repo, { committedAt: OLD })
    const w = world(on, [repo], { onTool: () => { commit(repo) } })
    await saveQueue(w.fs.io, DATA, { ...emptyQueue(), lastSeen: { 'C:/work/foo::main': base.hash } })
    seedQuiz(w, quizOf())
    await startUnreadable($, w)
    w.fs.makeReadable(ACTIVE)
    await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add a"' })
    await w.settle()

    await startUnreadable($, w)
    expect(await isRunningHere($, w)).toBe(true)
  })

  test('the same session, its id unreadable at the first start: a quiz first seen after a commit stays running', async ($, on) => {
    const repo = makeRepo('C:/work/foo')
    const base = commit(repo, { committedAt: OLD })
    const w = world(on, [repo], { onTool: () => { commit(repo) } })
    await saveQueue(w.fs.io, DATA, { ...emptyQueue(), lastSeen: { 'C:/work/foo::main': base.hash } })
    seedQuiz(w, quizOf())
    w.breakSessionId()
    await startHere($, w)
    w.restoreSessionId()
    await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add a"' })
    await w.settle()

    await startUnreadable($, w)
    expect(await isRunningHere($, w)).toBe(true)
  })

  test('another session: a running quiz of the old one is no quiz here; the next prompt costs no I/O', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w)
    w.enterSession(OTHER)
    await startUnreadable($, w)
    expect(w.statuses.at(-1)).toBe('1 quiz pending')
    await costsNoIo($, w)
    expect(activeOf(w).quiz!.isPaused).toBe(false)
  })

  test('another session: a paused quiz seen by the old one is not in the status', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 2)
    seedQuiz(w, PAUSED_HERE)
    await startHere($, w)
    w.enterSession(OTHER)
    await startUnreadable($, w)
    expect(w.statuses).toEqual([`${PAUSED} · 2 pending`, '2 quizzes pending'])
  })

  test('another session, then the old one again, both unreadable: still no quiz (the running view was dropped)', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    w.enterSession(OTHER)
    await startUnreadable($, w)
    w.enterSession(SESSION)
    await startHere($, w)
    await costsNoIo($, w)
  })

  test("another session that could read the file once: from then on its own view is the one kept", async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w)
    w.enterSession(OTHER)
    await startHere($, w)
    expect(w.statuses.at(-1)).toBe(PAUSED) // the other session's running quiz

    await startUnreadable($, w)
    expect(w.statuses.at(-1)).toBe(PAUSED)
  })

  test('another session: once the file can be read, a commit shows the quiz as paused', async ($, on) => {
    const repo = makeRepo('C:/work/foo')
    const base = commit(repo, { committedAt: OLD })
    const w = world(on, [repo], { onTool: () => { commit(repo) } })
    await saveQueue(w.fs.io, DATA, { ...emptyQueue(), lastSeen: { 'C:/work/foo::main': base.hash } })
    await startLive($, w)
    w.enterSession(OTHER)
    await startUnreadable($, w)

    w.fs.makeReadable(ACTIVE)
    await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add a"' })
    await w.settle()
    expect(w.statuses.at(-1)).toBe(PAUSED)
  })

  test('another session whose first prompt comes before its start: the view that prompt left is its own, and is kept', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w)
    w.enterSession(OTHER)
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    expect(w.statuses.at(-1)).toBe(PAUSED) // the old session's running quiz, seen from here
    expect(activeOf(w).quiz!.isPaused).toBe(false)

    await startUnreadable($, w)
    expect(w.statuses.at(-1)).toBe(PAUSED)
  })

  test('a prompt before any session start: no quiz, no I/O', async ($, on) => {
    const w = world(on, [])
    seedQuiz(w, quizOf())
    await costsNoIo($, w)
    expect(activeOf(w).quiz!.isPaused).toBe(false)
  })

  test('a session whose id cannot be read cannot be matched: no quiz, even with a readable file', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 2)
    seedQuiz(w, PAUSED_HERE)
    await startHere($, w)
    w.breakSessionId()
    await startHere($, w)
    expect(w.statuses).toEqual([`${PAUSED} · 2 pending`, '2 quizzes pending'])
  })

  test('the first start of a load, unreadable: no quiz', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    seedQuiz(w, quizOf())
    await startUnreadable($, w)
    expect(w.statuses).toEqual(['1 quiz pending'])
    await costsNoIo($, w)
  })
})

describe('corrupt pause state', () => {
  test('corrupt at session start: one notice, no quiz, the pending count shows, active.json is not touched', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    w.fs.store.set(ACTIVE, '{ broken')

    await $.session.start(START)
    await w.settle()
    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()

    expect(shown(w).map(log => log.text)).toEqual(['after-build-quiz: active.json is corrupt; it will be copied aside at the next /quiz'])
    expect(w.statuses.at(-1)).toBe('1 quiz pending')
    expect(w.fs.store.get(ACTIVE)).toBe('{ broken')
    expect(activeWrites(w)).toEqual([])
  })

  test('corrupt when the pause is written: copied aside, exactly one notice across two prompts, nothing thrown', async ($, on) => {
    const w = world(on, [])
    await seedPending(w, 1)
    await startLive($, w)

    w.fs.store.set(ACTIVE, '{ broken')
    const first = await $.prompt.submit(prompt('one'))
    await w.settle()
    w.fs.store.set(ACTIVE, '{ broken again')
    const second = await $.prompt.submit(prompt('two'))
    await w.settle()

    expect([first, second]).toEqual([{ text: 'one' }, { text: 'two' }])
    expect(shown(w).length).toBe(1)
    expect(shown(w)[0]!.text).toContain('active.json was corrupt; saved it as active.corrupt-')
    expect([...w.fs.store.keys()].filter(path => path.includes('active.corrupt-')).length).toBe(1)
    expect(w.statuses.at(-1)).toBe('1 quiz pending')
  })
})

describe('no leak through pause (SPEC 8)', () => {
  for (const [name, quiz] of [
    ['a running quiz', quizOf()],
    ['a held draft', quizOf({ held: DRAFT })],
    ['an unsent answer', quizOf({ held: UNSENT, attempt: { id: 'attempt-7', date: '2026-10-10T08:29:00.000Z' } })],
  ] as const) {
    test(`${name}: no question, key point or answer reaches a prompt result, the status line or any log`, async ($, on) => {
      const w = world(on, [])
      await seedPending(w, 2)
      await startLive($, w, quiz)

      const results = [
        await $.prompt.submit(prompt('fix the login bug')),
        await $.prompt.submit(prompt('/quiz the delay doubles.')),
      ]
      await w.settle()
      results.push(await $.prompt.submit(prompt('and now?', { kind: 'bridge' })))
      const ended = await $.session.end(END)
      await w.settle()

      expect(activeOf(w).quiz!.isPaused).toBe(true)
      const out = JSON.stringify({ results, ended, statuses: w.statuses, logs: w.logs, prompts: w.prompts })
      expect(out).not.toContain(CANARY)
      for (const result of results) expect(Object.keys(result)).toEqual(['text'])
    })
  }

  test('corrupt state holding private text: the notice and the debug log never quote it', async ($, on) => {
    const w = world(on, [])
    await startLive($, w)
    w.fs.store.set(ACTIVE, `{"version":1,"seq":5,"quiz":{"held":{"kind":"draft","text":"${CANARY}-DRAFT cut off he`)

    await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    await $.session.end(END)

    expect(shown(w).length).toBe(1)
    expect(JSON.stringify({ statuses: w.statuses, logs: w.logs })).not.toContain(CANARY)
  })
})
