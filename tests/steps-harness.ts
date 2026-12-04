// Test helper (not a test file): the /quiz steps over an in-memory data folder, with every effect recorded.
// Shared by the steps tests. `control.onUpdateActive` (and `onUpdateQueue`) runs as each active.json
// (queue.json) step begins: a test can queue a gated step on the line right then, to prove the next file step
// is a step of its own. The grader is a fake (`control.graded`, held back by `control.gradeGate`); the log is
// the real one, in the same in-memory folder.
import { expect } from 'claude-code/testing'

import { updateActive } from '../hooks/active.ts'
import type { ActiveFile, ActiveQuiz } from '../hooks/active.ts'
import type { Run } from '../hooks/git.ts'
import { makeLine } from '../hooks/line.ts'
import { appendAttempt, readLog } from '../hooks/log.ts'
import type { Attempt, LogEntry, LogIO } from '../hooks/log.ts'
import type { QuizView } from '../hooks/pause.ts'
import { emptyQueue, loadQueue, saveQueue, takeNext, updateQueue } from '../hooks/queue.ts'
import type { Queue, QueueEntry, QueueIO } from '../hooks/queue.ts'
import type { Graded, Prepared } from '../hooks/quiz.ts'
import { makeSteps } from '../hooks/steps.ts'
import type { StepDeps } from '../hooks/steps.ts'
import { memoryFs } from './fake-git.ts'
import { ACTIVE, CANARY, fileText, HASH, quizOf } from './quiz-fixture.ts'
import { DATA, pendingEntry, SESSION } from './world.ts'

export const NOW = '2026-12-02T10:00:00.000Z'
export const OTHER = 'session-two'
export const QUESTIONS = quizOf().questions
export const ENTRY: QueueEntry = { ...pendingEntry(HASH), subject: 'Add retry to the uploader' }
export const ANOTHER: QueueEntry = pendingEntry('d'.repeat(40))

export const gateOf = () => {
  let open!: () => void
  const gate = new Promise<void>(resolve => { open = resolve })
  return { gate, open }
}
export const drain = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }

const okRun: Run = async () => ({ exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

export type Options = { pending?: QueueEntry[]; quiz?: ActiveQuiz | null; logged?: Attempt[] }

// What the fake grader gives back by default: a 1 with a gap that cites a line.
export const GAP = 'CANARY-GAP the jitter is never mentioned; see src/upload.ts:20'
export const GRADED: Graded = { kind: 'graded', score: 1, gap: GAP, codeRefs: ['src/upload.ts:20'] }

// One grader call, and what active.json held as it began.
export type GradeCall = { index: number; answer: string; onDisk: ActiveQuiz | null | undefined }

export const harness = async (options: Options = {}) => {
  const fs = memoryFs()
  // The names in one folder, as $.fs.list gives them (the log reads its month files through it).
  const list = async (path: string) => [...fs.store.keys()]
    .filter(name => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes('/'))
    .map(name => name.slice(path.length + 1))
  if (options.pending !== undefined) await saveQueue(fs.io, DATA, { ...emptyQueue(), pending: options.pending })
  if (options.quiz !== undefined) fs.store.set(ACTIVE, fileText(options.quiz))
  for (const attempt of options.logged ?? []) await appendAttempt({ ...fs.io, list }, DATA, attempt, { now: NOW })
  fs.writes.length = 0

  const failing = new Set<string>()
  const io: QueueIO = {
    ...fs.io,
    write: async (path, text) => {
      if ([...failing].some(name => path.startsWith(name))) throw new Error('EACCES')
      await fs.io.write(path, text)
    },
  }
  const logIo: LogIO = { ...io, list }

  const events: string[] = []
  const rows: string[] = []
  const notices: string[] = []
  const views: QuizView[] = []
  const prepared: QueueEntry[] = []
  const grades: GradeCall[] = []
  const appended: { attempt: Attempt; onDisk: ActiveQuiz | null | undefined }[] = []
  const attempted: number[] = [] // questions the grader answered (graded or ungraded; not unavailable)
  const shownAt: { text: string; graded: number[] }[] = [] // each row, and the questions attempted before it
  const control = {
    sessionId: SESSION,
    isPlaced: true,
    placeThrows: false,
    result: { kind: 'ready', questions: QUESTIONS } as Prepared,
    gate: undefined as Promise<void> | undefined,
    onUpdateActive: undefined as (() => void) | undefined, // runs as each active.json step begins
    onUpdateQueue: undefined as (() => void) | undefined, // runs as each queue.json step begins
    graded: GRADED as Graded,
    gradeGate: undefined as Promise<void> | undefined,
    gradeThrows: false,
    onGrade: undefined as (() => void) | undefined, // runs as the grader is called, before it answers
  }
  let ids = 0
  const line = makeLine()

  const deps: StepDeps = {
    line,
    sessionId: () => control.sessionId,
    now: () => NOW,
    takeNext: () => {
      events.push('takeNext')
      return takeNext(io, DATA, NOW, { run: okRun, exists: async () => true })
    },
    updateQueue: change => {
      control.onUpdateQueue?.()
      return updateQueue(io, DATA, NOW, change)
    },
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
      shownAt.push({ text, graded: [...attempted] })
      return true
    },
    notice: text => { notices.push(text) },
    setView: view => { views.push(view) },
    grade: async (_quiz, index, answer) => {
      events.push('grade')
      grades.push({ index, answer, onDisk: active()?.quiz })
      control.onGrade?.()
      if (control.gradeGate !== undefined) await control.gradeGate
      if (control.gradeThrows) throw new Error('grader failed')
      if (control.graded.kind !== 'unavailable') attempted.push(index)
      return control.graded
    },
    appendLog: async attempt => {
      events.push('log')
      appended.push({ attempt, onDisk: active()?.quiz })
      return appendAttempt(logIo, DATA, attempt, { now: NOW })
    },
    findLogged: async attempt => {
      events.push('findLogged')
      const read = await readLog(logIo, DATA)
      return read.entries.find(entry => entry.id === attempt.id)
    },
    newId: () => `attempt-${++ids}`,
  }
  const active = (): ActiveFile | undefined => {
    const text = fs.store.get(ACTIVE)
    return text === undefined ? undefined : JSON.parse(text)
  }
  const steps = makeSteps(deps)
  // The same data folder seen by a new process (a restart, --continue): no view of the quiz in memory.
  const fresh = () => makeSteps(deps)
  // Another session's write: the quiz on disk replaced, with a higher seq so it wins the next load.
  const writeElsewhere = (quiz: ActiveQuiz | null) => fs.store.set(ACTIVE, fileText(quiz, (active()?.seq ?? 0) + 5))
  const log = async (): Promise<LogEntry[]> => (await readLog(logIo, DATA)).entries
  const queue = async (): Promise<Queue> => (await loadQueue(fs.io, DATA, NOW)).queue
  const activeWrites = () => fs.writes.filter(path => path.includes('/active'))
  const queueWrites = () => fs.writes.filter(path => path.includes('/queue'))
  return {
    fs, failing, events, rows, notices, views, prepared, control, line, steps, active, queue, activeWrites, queueWrites,
    grades, appended, shownAt, writeElsewhere, log, fresh,
  }
}

export type Harness = Awaited<ReturnType<typeof harness>>

export const expectNoLeak = (h: Harness) => {
  for (const text of h.notices) expect(text.includes(CANARY)).toBe(false)
  for (const row of h.rows) expect(row.includes('CANARY-KP')).toBe(false)
}
