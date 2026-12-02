import { describe, expect, test } from 'claude-code/testing'

import { updateActive } from '../hooks/active.ts'
import type { ActiveFile, ActiveQuiz } from '../hooks/active.ts'
import type { Run } from '../hooks/git.ts'
import { makeLine } from '../hooks/line.ts'
import type { QuizView } from '../hooks/pause.ts'
import { emptyQueue, loadQueue, saveQueue, takeNext, updateQueue } from '../hooks/queue.ts'
import type { Queue, QueueEntry, QueueIO } from '../hooks/queue.ts'
import type { Prepared } from '../hooks/quiz.ts'
import { makeSteps, NOTICES } from '../hooks/steps.ts'
import type { StepDeps } from '../hooks/steps.ts'
import { memoryFs } from './fake-git.ts'
import { ACTIVE, CANARY, DRAFT, fileText, HASH, quizOf } from './quiz-fixture.ts'
import { DATA, pendingEntry, QUEUE, SESSION } from './world.ts'

// 3i3a: the /quiz steps that start, show, resume and skip a quiz (SPEC 4, 7, 8). Every private string in the
// fixture starts with CANARY: rows may hold questions and drafts, notices never hold any of it, and no row
// shows a key point before an attempt.

const NOW = '2026-12-02T10:00:00.000Z'
const OTHER = 'session-two'
const QUESTIONS = quizOf().questions
const ENTRY: QueueEntry = { ...pendingEntry(HASH), subject: 'Add retry to the uploader' }
const ANOTHER: QueueEntry = pendingEntry('d'.repeat(40))

const gateOf = () => {
  let open!: () => void
  const gate = new Promise<void>(resolve => { open = resolve })
  return { gate, open }
}
const drain = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }

const okRun: Run = async () => ({ exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

type Options = { pending?: QueueEntry[]; quiz?: ActiveQuiz | null }

const harness = async (options: Options = {}) => {
  const fs = memoryFs()
  if (options.pending !== undefined) await saveQueue(fs.io, DATA, { ...emptyQueue(), pending: options.pending })
  if (options.quiz !== undefined) fs.store.set(ACTIVE, fileText(options.quiz))
  fs.writes.length = 0

  const failing = new Set<string>()
  const io: QueueIO = {
    ...fs.io,
    write: async (path, text) => {
      if ([...failing].some(name => path.startsWith(name))) throw new Error('EACCES')
      await fs.io.write(path, text)
    },
  }

  const events: string[] = []
  const rows: string[] = []
  const notices: string[] = []
  const views: QuizView[] = []
  const prepared: QueueEntry[] = []
  const control = {
    sessionId: SESSION,
    isPlaced: true,
    placeThrows: false,
    result: { kind: 'ready', questions: QUESTIONS } as Prepared,
    gate: undefined as Promise<void> | undefined,
    onUpdateActive: undefined as (() => void) | undefined, // runs as each active.json step begins
  }
  const line = makeLine()

  const deps: StepDeps = {
    line,
    sessionId: () => control.sessionId,
    now: () => NOW,
    takeNext: () => {
      events.push('takeNext')
      return takeNext(io, DATA, NOW, { run: okRun, exists: async () => true })
    },
    updateQueue: change => updateQueue(io, DATA, NOW, change),
    updateActive: change => {
      control.onUpdateActive?.()
      return updateActive(io, DATA, NOW, change)
    },
    prepare: async entry => {
      events.push('prepare')
      prepared.push(entry)
      if (control.gate !== undefined) await control.gate
      return control.result
    },
    show: async text => {
      events.push('show')
      if (control.placeThrows) throw new Error('no surface')
      if (!control.isPlaced) return false
      rows.push(text)
      return true
    },
    notice: text => { notices.push(text) },
    setView: view => { views.push(view) },
  }
  const steps = makeSteps(deps)
  const active = (): ActiveFile | undefined => {
    const text = fs.store.get(ACTIVE)
    return text === undefined ? undefined : JSON.parse(text)
  }
  const queue = async (): Promise<Queue> => (await loadQueue(fs.io, DATA, NOW)).queue
  const activeWrites = () => fs.writes.filter(path => path.includes('/active'))
  const queueWrites = () => fs.writes.filter(path => path.includes('/queue'))
  return { fs, failing, events, rows, notices, views, prepared, control, line, steps, active, queue, activeWrites, queueWrites }
}

type Harness = Awaited<ReturnType<typeof harness>>

const expectNoLeak = (h: Harness) => {
  for (const text of h.notices) expect(text.includes(CANARY)).toBe(false)
  for (const row of h.rows) expect(row.includes('CANARY-KP')).toBe(false)
}

describe('start: bare /quiz with no quiz', () => {
  test('the newest pending commit is prepared; the quiz is saved for this session at question 1, which is shown', async () => {
    const h = await harness({ pending: [ANOTHER, ENTRY] })
    await h.steps.bare()

    expect(h.prepared).toEqual([ENTRY])
    expect(h.active()?.quiz).toEqual({
      sessionId: SESSION, isPaused: false, pausedAt: null, startedAt: NOW,
      commit: { repo: ENTRY.repo, repoName: ENTRY.repoName, hash: ENTRY.hash, subject: ENTRY.subject },
      questions: QUESTIONS, current: 0, held: null, attempt: null,
    })
    expect(h.rows.length).toBe(2)
    expect(h.rows[1]!.includes(QUESTIONS[0]!.question)).toBe(true)
    expect(h.rows[1]!.includes('Question 1 of 3')).toBe(true)
    expect(h.rows.some(row => row.includes(QUESTIONS[1]!.question))).toBe(false)
    expect(h.views.at(-1)).toBe('live')
    expectNoLeak(h)
  })

  test('a row says the quiz is being prepared BEFORE any model call', async () => {
    const h = await harness({ pending: [ENTRY] })
    await h.steps.bare()
    expect(h.events.slice(0, 3)).toEqual(['takeNext', 'show', 'prepare'])
    expect(h.rows[0]!.includes(CANARY)).toBe(false)
  })

  test('the quiz on disk takes nothing from the queue: the commit stays pending until finished or skipped', async () => {
    const h = await harness({ pending: [ENTRY] })
    await h.steps.bare()
    expect((await h.queue()).pending).toEqual([ENTRY])
    expect(h.queueWrites()).toEqual([])
  })

  test('nothing pending: one notice, no model call, nothing written, no row', async () => {
    const h = await harness({ pending: [] })
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.nothingPending])
    expect(h.prepared).toEqual([])
    expect(h.fs.writes).toEqual([])
    expect(h.rows).toEqual([])
  })

  test('no surface to draw the row: a notice, and it stops before the model call (nothing written)', async () => {
    const h = await harness({ pending: [ENTRY] })
    h.control.isPlaced = false
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.noSurface])
    expect(h.prepared).toEqual([])
    expect(h.activeWrites()).toEqual([])
  })

  test('a place that throws counts as no surface', async () => {
    const h = await harness({ pending: [ENTRY] })
    h.control.placeThrows = true
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.noSurface])
    expect(h.prepared).toEqual([])
  })

  test('the model could not be reached: a notice, no quiz saved, the commit stays pending', async () => {
    const h = await harness({ pending: [ENTRY] })
    h.control.result = { kind: 'unavailable', reason: 'api-error' }
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.unavailable])
    expect(h.activeWrites()).toEqual([])
    expect((await h.queue()).pending).toEqual([ENTRY])
    expect(h.views.includes('live')).toBe(false)
  })

  test('questions that could not be grounded: a notice (and the queue\'s own one), no quiz saved', async () => {
    const h = await harness({ pending: [ENTRY] })
    h.control.result = { kind: 'ungrounded', reasons: ['CANARY-REASON cites'], isExpired: true, notice: 'queue notice' }
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.ungrounded, 'queue notice'])
    expect(h.activeWrites()).toEqual([])
    expectNoLeak(h)
  })

  test('the queue cannot be read: its notice, no model call', async () => {
    const h = await harness({ pending: [ENTRY] })
    h.fs.makeUnreadable(QUEUE)
    await h.steps.bare()
    expect(h.notices.length).toBe(1)
    expect(h.notices[0]!.includes('queue.json')).toBe(true)
    expect(h.prepared).toEqual([])
  })

  test('active.json cannot be read: its notice; nothing is taken or prepared (a quiz could not be saved)', async () => {
    const h = await harness({ pending: [ENTRY], quiz: null })
    h.fs.makeUnreadable(ACTIVE)
    await h.steps.bare()
    expect(h.notices.length).toBe(1)
    expect(h.notices[0]!.includes('active.json')).toBe(true)
    expect(h.events).toEqual([])
  })

  test('the quiz could not be saved: a notice, no question row, the view is not live', async () => {
    const h = await harness({ pending: [ENTRY] })
    h.failing.add(ACTIVE)
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.saveFailed])
    expect(h.rows.length).toBe(1) // the "preparing" row only
    expect(h.views.includes('live')).toBe(false)
  })

  test('another session saved a quiz while this one was preparing: theirs is kept, this one is dropped', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    h.control.gate = gate
    const started = h.steps.bare()
    await drain()
    const theirs = quizOf({ sessionId: OTHER, startedAt: '2026-12-02T09:59:00.000Z' })
    h.fs.store.set(ACTIVE, fileText(theirs, 7))
    open()
    await started

    expect(h.active()?.quiz).toEqual(theirs)
    expect(h.notices).toEqual([NOTICES.otherQuiz])
    expect(h.rows.length).toBe(1)
    expect(h.views.at(-1)).toBe('paused')
  })
})

describe('start: one at a time, and model calls off the line', () => {
  test('the first file step waits its turn on the line', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    const before = h.line(() => gate)
    const started = h.steps.bare()
    await drain()
    expect(h.events).toEqual([])
    open()
    await before
    await started
    expect(h.events[0]).toBe('takeNext')
  })

  test('the pick is a step of its own on the line: one queued while active.json was read goes first', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    let before: Promise<unknown> | undefined
    h.control.onUpdateActive = () => { before ??= h.line(() => gate) }
    const started = h.steps.bare()
    await drain()
    expect(h.events).toEqual([])
    open()
    await before
    await started
    expect(h.events[0]).toBe('takeNext')
  })

  test('the quiz is saved on the line: a step queued while preparing goes first', async () => {
    const h = await harness({ pending: [ENTRY] })
    const preparing = gateOf()
    h.control.gate = preparing.gate
    const started = h.steps.bare()
    await drain()
    const held = gateOf()
    const before = h.line(() => held.gate)
    preparing.open()
    await drain()
    expect(h.active()).toBeUndefined()
    held.open()
    await before
    await started
    expect(h.active()?.quiz?.current).toBe(0)
  })

  test('preparing does not hold the line: a step queued meanwhile runs before the questions land', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    h.control.gate = gate
    const started = h.steps.bare()
    await drain()
    const other = h.line(async () => 'ran')
    expect(await other).toBe('ran')
    expect(h.active()).toBeUndefined()
    open()
    await started
    expect(h.active()?.quiz?.current).toBe(0)
  })

  test('isPreparing is true only while the questions are being prepared', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    h.control.gate = gate
    expect(h.steps.isPreparing()).toBe(false)
    const started = h.steps.bare()
    await drain()
    expect(h.steps.isPreparing()).toBe(true)
    open()
    await started
    expect(h.steps.isPreparing()).toBe(false)
  })

  test('a second bare /quiz while preparing: a notice, and only one model call', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    h.control.gate = gate
    const first = h.steps.bare()
    await drain()
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.preparing])
    open()
    await first
    expect(h.prepared.length).toBe(1)
  })

  test('isPreparing is false again after a failed preparation', async () => {
    const h = await harness({ pending: [ENTRY] })
    h.control.result = { kind: 'unavailable', reason: 'error' }
    await h.steps.bare()
    expect(h.steps.isPreparing()).toBe(false)
  })
})

describe('start: a prompt sent while the quiz is being prepared (SPEC 7)', () => {
  test('the quiz is saved already paused; question 1 waits for /quiz; a notice says it is ready', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    h.control.gate = gate
    const started = h.steps.bare()
    await drain()
    h.steps.notePause()
    open()
    await started

    const quiz = h.active()?.quiz
    expect(quiz?.isPaused).toBe(true)
    expect(quiz?.pausedAt).toBe(NOW)
    expect(quiz?.sessionId).toBe(SESSION)
    expect(h.rows.length).toBe(1)
    expect(h.notices).toEqual([NOTICES.readyPaused])
    expect(h.views.at(-1)).toBe('paused')
  })

  test('a pause noted while nothing is being prepared has no effect on a later start', async () => {
    const h = await harness({ pending: [ENTRY] })
    h.steps.notePause()
    await h.steps.bare()
    expect(h.active()?.quiz?.isPaused).toBe(false)
    expect(h.views.at(-1)).toBe('live')
  })

  test('the pause belongs to that preparation only: the next start is not paused', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    h.control.gate = gate
    const started = h.steps.bare()
    await drain()
    h.steps.notePause()
    open()
    await started
    h.fs.store.set(ACTIVE, fileText(null, 9))
    h.control.gate = undefined
    await h.steps.bare()
    expect(h.active()?.quiz?.isPaused).toBe(false)
  })
})

describe('show and resume: bare /quiz with a quiz', () => {
  test('this session\'s running quiz: the current question is shown again, nothing is written', async () => {
    const h = await harness({ quiz: quizOf() })
    await h.steps.bare()
    expect(h.rows.length).toBe(1)
    expect(h.rows[0]!.includes(QUESTIONS[1]!.question)).toBe(true)
    expect(h.rows[0]!.includes('Question 2 of 3')).toBe(true)
    expect(h.activeWrites()).toEqual([])
    expect(h.prepared).toEqual([])
    expect(h.events.includes('takeNext')).toBe(false)
    expect(h.views.at(-1)).toBe('live')
    expectNoLeak(h)
  })

  test('a paused quiz is resumed: unpaused, saved, shown, live', async () => {
    const h = await harness({ quiz: quizOf({ isPaused: true, pausedAt: '2026-12-01T10:00:00.000Z' }) })
    await h.steps.bare()
    const quiz = h.active()?.quiz
    expect(quiz?.isPaused).toBe(false)
    expect(quiz?.pausedAt).toBe(null)
    expect(h.rows.length).toBe(1)
    expect(h.views.at(-1)).toBe('live')
  })

  test('a quiz another session left is taken over by this one', async () => {
    const h = await harness({ quiz: quizOf({ sessionId: OTHER }) })
    await h.steps.bare()
    expect(h.active()?.quiz?.sessionId).toBe(SESSION)
    expect(h.views.at(-1)).toBe('live')
  })

  test('a held draft is shown with the question, with how to add to it or send it', async () => {
    const h = await harness({ quiz: quizOf({ held: DRAFT }) })
    await h.steps.bare()
    expect(h.rows[0]!.includes(DRAFT.text)).toBe(true)
    expect(h.rows[0]!.includes('/quiz send')).toBe(true)
    expect(h.active()?.quiz?.held).toEqual(DRAFT)
    expectNoLeak(h)
  })

  test('no surface: a notice; a paused quiz is NOT resumed', async () => {
    const h = await harness({ quiz: quizOf({ isPaused: true, pausedAt: '2026-12-01T10:00:00.000Z' }) })
    h.control.isPlaced = false
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.noSurface])
    expect(h.activeWrites()).toEqual([])
    expect(h.views.includes('live')).toBe(false)
  })

  test('the resume could not be saved: a notice, the view is not live', async () => {
    const h = await harness({ quiz: quizOf({ isPaused: true, pausedAt: '2026-12-01T10:00:00.000Z' }) })
    h.failing.add(ACTIVE)
    await h.steps.bare()
    expect(h.notices).toEqual([NOTICES.saveFailed])
    expect(h.views.includes('live')).toBe(false)
  })

  test('the resume is a step of its own on the line: one queued while active.json was read goes first', async () => {
    const h = await harness({ quiz: quizOf({ isPaused: true, pausedAt: '2026-12-01T10:00:00.000Z' }) })
    const { gate, open } = gateOf()
    let before: Promise<unknown> | undefined
    h.control.onUpdateActive = () => { before ??= h.line(() => gate) }
    const shown = h.steps.bare()
    await drain()
    expect(h.activeWrites()).toEqual([])
    open()
    await before
    await shown
    expect(h.activeWrites().length).toBe(2)
  })
})

describe('skip', () => {
  test('the commit is marked skipped FIRST, then the quiz is cleared; the view is none; a notice says so', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf() })
    await h.steps.skip()

    expect((await h.queue()).pending).toEqual([{ ...ENTRY, skippedAt: NOW }])
    expect(h.active()?.quiz).toBe(null)
    const firstQueue = h.fs.writes.findIndex(path => path.includes('/queue'))
    const firstActive = h.fs.writes.findIndex(path => path.includes('/active'))
    expect(firstQueue >= 0 && firstActive > firstQueue).toBe(true)
    expect(h.views.at(-1)).toBe('none')
    expect(h.notices).toEqual([NOTICES.skipped])
    expect(h.rows).toEqual([])
    expectNoLeak(h)
  })

  test('a paused quiz is skipped without being resumed first', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf({ isPaused: true, pausedAt: '2026-12-01T10:00:00.000Z' }) })
    await h.steps.skip()
    expect(h.active()?.quiz).toBe(null)
    expect(h.activeWrites().length).toBe(2) // one save: the clear
  })

  test('another session\'s quiz is skipped too', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf({ sessionId: OTHER }) })
    await h.steps.skip()
    expect(h.active()?.quiz).toBe(null)
  })

  test('no quiz: a notice, nothing written', async () => {
    const h = await harness({ pending: [ENTRY], quiz: null })
    await h.steps.skip()
    expect(h.notices).toEqual([NOTICES.noQuiz])
    expect(h.fs.writes).toEqual([])
  })

  test('a commit no longer pending: the queue is not written, the quiz is still cleared', async () => {
    const h = await harness({ pending: [ANOTHER], quiz: quizOf() })
    await h.steps.skip()
    expect(h.queueWrites()).toEqual([])
    expect(h.active()?.quiz).toBe(null)
  })

  test('the queue cannot be read: the quiz is still cleared, and the queue\'s notice is shown', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf() })
    h.fs.makeUnreadable(QUEUE)
    await h.steps.skip()
    expect(h.active()?.quiz).toBe(null)
    expect(h.notices.some(text => text.includes('queue.json'))).toBe(true)
  })

  test('while a quiz is being prepared: refused with a notice; the quiz is still saved when it lands', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    h.control.gate = gate
    const started = h.steps.bare()
    await drain()
    await h.steps.skip()
    expect(h.notices).toEqual([NOTICES.skipWhilePreparing])
    open()
    await started
    expect(h.active()?.quiz?.current).toBe(0)
  })

  test('both writes wait their turn on the line', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf() })
    const { gate, open } = gateOf()
    const before = h.line(() => gate)
    const skipped = h.steps.skip()
    await drain()
    expect(h.fs.writes).toEqual([])
    open()
    await before
    await skipped
    expect(h.active()?.quiz).toBe(null)
  })
})

describe('notices: fixed and content-free', () => {
  test('every notice text is a non-empty fixed string with no quiz content', () => {
    for (const text of Object.values(NOTICES)) {
      expect(typeof text).toBe('string')
      expect(text.length > 0).toBe(true)
      expect(text.includes(CANARY)).toBe(false)
    }
  })

  test('a full run (start, show, skip) puts no quiz content in any notice and no key point in any row', async () => {
    const h = await harness({ pending: [ENTRY] })
    await h.steps.bare()
    await h.steps.bare()
    await h.steps.skip()
    expectNoLeak(h)
    expect(h.rows.length).toBe(3)
  })
})
