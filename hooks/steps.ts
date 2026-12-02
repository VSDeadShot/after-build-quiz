import type { ActiveQuiz, Change, Update } from './active.ts'
import type { Line } from './line.ts'
import { resume, viewOf } from './pause.ts'
import type { QuizView } from './pause.ts'
import { markSkipped } from './queue.ts'
import type { QueueChange, QueueEntry, QueueUpdate, Taken } from './queue.ts'
import type { Prepared } from './quiz.ts'

// The /quiz steps (SPEC 4, 7, 8): start, show, resume and skip. Every effect is handed in. File steps go on
// the line, one at a time with commit detection, the sweep and pauses; preparing the questions (pack and
// model call) stays off it. Quiz content reaches the person only through `show` (a placed row); notices are
// fixed texts, or the stores' own, and never hold quiz content. Nothing here throws.

export type StepDeps = {
  line: Line
  sessionId: () => string
  now: () => string
  takeNext: () => Promise<Taken>
  updateQueue: (change: QueueChange) => Promise<QueueUpdate>
  updateActive: (change: Change) => Promise<Update>
  prepare: (entry: QueueEntry) => Promise<Prepared> // off the line
  show: (text: string) => Promise<boolean> // a placed row; false: no surface drew it
  notice: (text: string) => void
  setView: (view: QuizView) => void // register's view of the quiz, for the pause and the status line
}

export type Steps = {
  bare: () => Promise<void> // `/quiz`: show or resume the quiz, or start one
  skip: () => Promise<void> // `/quiz skip`
  notePause: () => void // a pausing prompt arrived while a quiz is being prepared
  isPreparing: () => boolean
}

const PREFIX = 'after-build-quiz: '

export const NOTICES = {
  preparing: `${PREFIX}a quiz is being prepared; it will show here when it is ready`,
  nothingPending: `${PREFIX}no commits are waiting for a quiz`,
  noSurface: `${PREFIX}the quiz cannot be shown here; run /quiz in an interactive session`,
  unavailable: `${PREFIX}the quiz could not be prepared (the model could not be reached); the commit stays pending, /quiz to try again`,
  ungrounded: `${PREFIX}could not write questions grounded in this commit's diff`,
  otherQuiz: `${PREFIX}another session started a quiz meanwhile; /quiz to resume it here`,
  readyPaused: `${PREFIX}your quiz is ready and paused; /quiz to start it`,
  saveFailed: `${PREFIX}could not save active.json; /quiz to try again`,
  noQuiz: `${PREFIX}no quiz in progress`,
  skipped: `${PREFIX}quiz skipped; its commit stays pending, ranked behind the others`,
  skipWhilePreparing: `${PREFIX}a quiz is being prepared; /quiz skip once it is shown`,
  failed: `${PREFIX}/quiz ran into an error; try again`,
} as const

const LABELS = { why: 'WHY', concept: 'CONCEPT', explain: 'EXPLAIN IT BACK' } as const

const short = (hash: string) => hash.slice(0, 7)

const sameQuiz = (a: ActiveQuiz, b: ActiveQuiz) => a.startedAt === b.startedAt && a.commit.hash === b.commit.hash

const preparingRow = (entry: QueueEntry) => `Preparing a quiz on ${entry.repoName} ${short(entry.hash)}: ${entry.subject}`

// The current question, and the held draft if there is one. Never a key point: those follow an attempt.
const questionRow = (quiz: ActiveQuiz): string => {
  const index = quiz.current
  const question = quiz.questions[index]!
  const lines = [
    `Quiz on ${quiz.commit.repoName} ${short(quiz.commit.hash)}: ${quiz.commit.subject}`,
    `Question ${index + 1} of 3 (${LABELS[question.qtype]}): ${question.question}`,
  ]
  if (quiz.held?.kind === 'draft') {
    lines.push('Your draft so far:', quiz.held.text, '/quiz <more> adds a line to it; /quiz send grades it as it is.')
  } else {
    lines.push('Answer with /quiz <your answer> (Ctrl+J for a new line). /quiz skip ends the quiz.')
  }
  return lines.join('\n')
}

export const makeSteps = (deps: StepDeps): Steps => {
  // Set while a start is under way, from the pick to the save; `isPauseAsked` is what notePause records.
  let preparing: { isPauseAsked: boolean } | undefined

  const notice = (text: string) => {
    try {
      deps.notice(text)
    } catch {
      // a notice that cannot be shown changes nothing
    }
  }

  const show = async (text: string): Promise<boolean> => {
    try {
      return await deps.show(text)
    } catch {
      return false
    }
  }

  const setView = (view: QuizView) => {
    try {
      deps.setView(view)
    } catch {
      // the view is register's; nothing to undo here
    }
  }

  // Show first; resume only once a row was drawn, so a session with no surface takes nothing over.
  const showQuiz = async (quiz: ActiveQuiz) => {
    if (!(await show(questionRow(quiz)))) {
      notice(NOTICES.noSurface)
      return
    }
    const sessionId = deps.sessionId()
    if (viewOf(quiz, sessionId) === 'live') {
      setView('live')
      return
    }
    const resumed = await deps.line(() =>
      deps.updateActive(onDisk => (onDisk !== null && sameQuiz(onDisk, quiz) ? resume(onDisk, sessionId) : onDisk)),
    )
    if (resumed?.notice !== undefined) notice(resumed.notice)
    const now = resumed?.quiz
    if (now !== undefined && now !== null && sameQuiz(now, quiz) && viewOf(now, sessionId) === 'live') {
      setView('live')
      return
    }
    notice(NOTICES.saveFailed)
  }

  const start = async () => {
    if (preparing !== undefined) {
      notice(NOTICES.preparing)
      return
    }
    const mine = { isPauseAsked: false }
    preparing = mine
    try {
      const taken = await deps.line(() => deps.takeNext())
      if (taken === undefined) {
        notice(NOTICES.failed)
        return
      }
      if (taken.notice !== undefined) notice(taken.notice)
      const entry = taken.entry
      if (entry === undefined) {
        if (taken.notice === undefined) notice(NOTICES.nothingPending)
        return
      }

      // No model call unless a surface can draw the quiz.
      if (!(await show(preparingRow(entry)))) {
        notice(NOTICES.noSurface)
        return
      }

      let prepared: Prepared
      try {
        prepared = await deps.prepare(entry)
      } catch {
        prepared = { kind: 'unavailable', reason: 'error' }
      }
      if (prepared.kind === 'unavailable') {
        notice(NOTICES.unavailable)
        return
      }
      if (prepared.kind === 'ungrounded') {
        notice(NOTICES.ungrounded)
        if (prepared.notice !== undefined) notice(prepared.notice)
        return
      }

      // Saved only while active.json still holds no quiz: another session's quiz is never overwritten.
      // Whether a pause was asked for is read inside the step, as late as it can be.
      const sessionId = deps.sessionId()
      const questions = prepared.questions
      const made: { quiz?: ActiveQuiz } = {}
      const saved = await deps.line(() =>
        deps.updateActive(onDisk => {
          if (onDisk !== null) return onDisk
          const now = deps.now()
          const isPaused = mine.isPauseAsked
          made.quiz = {
            sessionId, isPaused, pausedAt: isPaused ? now : null, startedAt: now,
            commit: { repo: entry.repo, repoName: entry.repoName, hash: entry.hash, subject: entry.subject },
            questions, current: 0, held: null, attempt: null,
          }
          return made.quiz
        }),
      )
      preparing = undefined // from here a pausing prompt meets a saved quiz and pauses it as usual

      if (saved?.notice !== undefined) notice(saved.notice)
      if (saved === undefined || saved.quiz === null) {
        notice(NOTICES.saveFailed)
        return
      }
      if (made.quiz === undefined || saved.quiz !== made.quiz) {
        notice(NOTICES.otherQuiz)
        setView(viewOf(saved.quiz, sessionId))
        return
      }
      if (saved.quiz.isPaused) {
        setView('paused')
        notice(NOTICES.readyPaused)
        return
      }
      setView('live')
      if (!(await show(questionRow(saved.quiz)))) notice(NOTICES.noSurface)
    } finally {
      if (preparing === mine) preparing = undefined
    }
  }

  return {
    isPreparing: () => preparing !== undefined,

    notePause: () => {
      if (preparing !== undefined) preparing.isPauseAsked = true
    },

    bare: async () => {
      try {
        if (preparing !== undefined) {
          notice(NOTICES.preparing)
          return
        }
        const read = await deps.line(() => deps.updateActive(quiz => quiz))
        if (read === undefined) {
          notice(NOTICES.failed)
          return
        }
        if (read.notice !== undefined) notice(read.notice)
        if (read.quiz !== null) {
          await showQuiz(read.quiz)
          return
        }
        // Unreadable, or corrupt (copied aside or not): said in the notice; /quiz again starts afresh.
        if (read.notice !== undefined || read.isUnreadable === true) return
        await start()
      } catch {
        notice(NOTICES.failed)
      }
    },

    // The commit is marked skipped first, then the quiz is cleared: a crash in between leaves a quiz that
    // can still be resumed. Any session's quiz, paused or not, is ended without being resumed.
    skip: async () => {
      try {
        if (preparing !== undefined) {
          notice(NOTICES.skipWhilePreparing)
          return
        }
        const done = await deps.line(async () => {
          const read = await deps.updateActive(quiz => quiz)
          const quiz = read.quiz
          if (quiz === null) return { read }
          const marked = await deps.updateQueue(queue => markSkipped(queue, quiz.commit, deps.now()))
          const cleared = await deps.updateActive(onDisk => (onDisk !== null && sameQuiz(onDisk, quiz) ? null : onDisk))
          return { read, marked, cleared }
        })
        if (done === undefined) {
          notice(NOTICES.failed)
          return
        }
        if (done.read.notice !== undefined) notice(done.read.notice)
        if (done.marked === undefined || done.cleared === undefined) {
          if (done.read.notice === undefined) notice(NOTICES.noQuiz)
          return
        }
        if (done.marked.notice !== undefined) notice(done.marked.notice)
        if (done.cleared.notice !== undefined) notice(done.cleared.notice)
        if (!done.cleared.isSaved) {
          notice(NOTICES.saveFailed)
          return
        }
        setView('none')
        notice(NOTICES.skipped)
      } catch {
        notice(NOTICES.failed)
      }
    },
  }
}
