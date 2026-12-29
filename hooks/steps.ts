import type { ActiveQuiz, Change, Held, Update } from './active.ts'
import { looksCutOff } from './cutoff.ts'
import type { Line } from './line.ts'
import type { AppendResult, Attempt, LogEntry } from './log.ts'
import { resume, viewOf } from './pause.ts'
import type { QuizView } from './pause.ts'
import { completeCommit, markSkipped } from './queue.ts'
import type { QueueChange, QueueEntry, QueueUpdate, Taken } from './queue.ts'
import { toAttempt } from './quiz.ts'
import type { Graded, Prepared } from './quiz.ts'

// The /quiz steps (SPEC 4, 6, 7, 8, 9): start, show, resume, skip, answer, send. Every effect is handed in.
// File steps go on the line, one at a time with commit detection, the sweep and pauses; preparing the
// questions and grading (pack and model call) stay off it. Quiz content reaches the person only through
// `show` (a placed row); notices are fixed texts, or the stores' own, and never hold quiz content.
// Nothing here throws.

export type StepDeps = {
  line: Line
  sessionId: () => string
  now: () => string
  takeNext: () => Promise<Taken>
  updateQueue: (change: QueueChange) => Promise<QueueUpdate>
  updateActive: (change: Change) => Promise<Update>
  prepare: (entry: QueueEntry) => Promise<Prepared> // off the line
  grade: (quiz: ActiveQuiz, index: number, answer: string) => Promise<Graded> // off the line
  appendLog: (attempt: Attempt) => Promise<AppendResult>
  findLogged: (attempt: { id: string; date: string }) => Promise<LogEntry | undefined>
  newId: () => string
  show: (text: string) => Promise<boolean> // a placed row; false: no surface drew it
  notice: (text: string) => void
  setView: (view: QuizView) => void // register's view of the quiz, for the pause and the status line
}

export type Steps = {
  bare: () => Promise<void> // `/quiz`: show or resume the quiz, send an unsent answer again, or start one
  answer: (text: string) => Promise<void> // `/quiz <answer>`
  send: () => Promise<void> // `/quiz send`
  skip: () => Promise<void> // `/quiz skip`
  notePause: () => void // a pausing prompt arrived while a quiz is being prepared
  isPreparing: () => boolean
  isGrading: () => boolean // an answer is being saved, graded or landed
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
  noSurfaceAnswer: `${PREFIX}your answer cannot be shown here, so it was not saved or graded; retype it with /quiz in an interactive session`,
  grading: `${PREFIX}an answer is being graded; its grade will show here`,
  busy: `${PREFIX}your answer was not graded: a quiz is being prepared or an answer graded; retype it once that is shown`,
  noDraft: `${PREFIX}no draft is held; /quiz <answer> answers the current question`,
  staleView: `${PREFIX}the quiz changed in another session since it was shown here; your answer was not graded. /quiz shows where it stands`,
  gradeUnavailable: `${PREFIX}the answer could not be graded (the model could not be reached); it is kept, /quiz to send it again`,
  notGraded: `${PREFIX}the text just typed was not graded: an earlier answer to this question was already saved, and its grade is shown instead`,
  answerNoQuiz: `${PREFIX}no quiz was in progress, so that text was not graded; a quiz is starting`,
  answerAgain: `${PREFIX}this session had not shown the current question yet, so that text was not graded; the question is shown above, answer it again with /quiz <answer>`,
  finished: `${PREFIX}quiz finished; its commit is no longer pending`,
  finishedPending: `${PREFIX}quiz finished, but its commit could not be taken off the pending list; it may be quizzed again`,
  rowNotShown: `${PREFIX}the grade could not be shown here; the attempt was logged`,
  // Reserved: what /quiz answers with until these parts are wired.
  statsLater: `${PREFIX}/quiz stats is not available yet`,
  calibrateLater: `${PREFIX}/quiz calibrate is not available yet`,
} as const

const LABELS = { why: 'WHY', concept: 'CONCEPT', explain: 'EXPLAIN IT BACK' } as const

const short = (hash: string) => hash.slice(0, 7)

const sameQuiz = (a: ActiveQuiz, b: ActiveQuiz) => a.startedAt === b.startedAt && a.commit.hash === b.commit.hash

// The same quiz, still at the question asked.
const isAt = (onDisk: ActiveQuiz | null, quiz: ActiveQuiz, index: number): onDisk is ActiveQuiz =>
  onDisk !== null && sameQuiz(onDisk, quiz) && onDisk.current === index

const preparingRow = (entry: QueueEntry) => `Preparing a quiz on ${entry.repoName} ${short(entry.hash)}: ${entry.subject}`

const echoRow = (text: string) => ['Your answer:', text].join('\n')

// The current question, and the held draft or unsent answer if there is one. Never a key point: those
// follow an attempt.
const questionRow = (quiz: ActiveQuiz): string => {
  const index = quiz.current
  const question = quiz.questions[index]!
  const lines = [
    `Quiz on ${quiz.commit.repoName} ${short(quiz.commit.hash)}: ${quiz.commit.subject}`,
    `Question ${index + 1} of 3 (${LABELS[question.qtype]}): ${question.question}`,
  ]
  if (quiz.held?.kind === 'draft') {
    lines.push('Your draft so far:', quiz.held.text, '/quiz <more> adds a line to it; /quiz send grades it as it is.')
  } else if (quiz.held?.kind === 'unsent') {
    lines.push('Your answer to it:', quiz.held.text)
  } else {
    lines.push('Answer with /quiz <your answer> (Ctrl+J for a new line). /quiz skip ends the quiz.')
  }
  return lines.join('\n')
}

// After an attempt: the score, the gap, and that question's key points (SPEC 6).
const gradeRow = (quiz: ActiveQuiz, index: number, score: number | null, gap: string | null): string => {
  const question = quiz.questions[index]!
  const lines = [
    `Question ${index + 1} of 3 (${LABELS[question.qtype]}): graded`,
    score === null ? 'Score: not graded' : `Score: ${score}/2`,
  ]
  if (gap !== null && gap !== '') lines.push(`Gap: ${gap}`)
  lines.push('Key points:', ...question.keyPoints.map(point => `- ${point}`))
  return lines.join('\n')
}

// What was last shown, and the session it was shown in: an answer is graded only against that question, in that
// session. With nothing shown in this session (a new process, a restart, --continue, /clear, /resume) an answer
// is never graded: the question is shown first.
type Shown = { sessionId: string; startedAt: string; hash: string; current: number }
const shownOf = (quiz: ActiveQuiz, sessionId: string): Shown =>
  ({ sessionId, startedAt: quiz.startedAt, hash: quiz.commit.hash, current: quiz.current })

type Ask = { kind: 'answer'; text: string } | { kind: 'send' } | { kind: 'resend' }

// What the first step of an answer, a send or a resend found on disk, and what it saved.
type Plan =
  | { kind: 'stale' | 'none' | 'unseen' | 'noDraft' | 'idle' }
  | { kind: 'draft'; quiz: ActiveQuiz }
  | { kind: 'grade'; quiz: ActiveQuiz; text: string }
  | { kind: 'logged'; quiz: ActiveQuiz; text: string; attempt: { id: string; date: string } } // saved before a crash

type Landed = Exclude<Graded, { kind: 'unavailable' }>

export const makeSteps = (deps: StepDeps): Steps => {
  // Set while a start is under way, from the pick to the save; `isPauseAsked` is what notePause records.
  let preparing: { isPauseAsked: boolean } | undefined
  // Set while an answer is saved, graded and landed (one at a time).
  let isBusy = false
  let shown: Shown | undefined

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

  const grade = async (quiz: ActiveQuiz, index: number, text: string): Promise<Graded> => {
    try {
      return await deps.grade(quiz, index, text)
    } catch {
      return { kind: 'unavailable', reason: 'error' }
    }
  }

  const findLogged = async (attempt: { id: string; date: string }): Promise<LogEntry | undefined> => {
    try {
      return await deps.findLogged(attempt)
    } catch {
      return undefined
    }
  }

  const appendLog = async (attempt: Attempt) => {
    try {
      const logged = await deps.appendLog(attempt)
      if (logged.notice !== undefined) notice(logged.notice)
    } catch {
      // not logged; the grade is still shown and the quiz moves on
    }
  }

  // Show first; resume only once a row was drawn, so a session with no surface takes nothing over.
  const showQuiz = async (quiz: ActiveQuiz) => {
    const sessionId = deps.sessionId()
    if (!(await show(questionRow(quiz)))) {
      notice(NOTICES.noSurface)
      return
    }
    shown = shownOf(quiz, sessionId)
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
    shown = undefined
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
      if (await show(questionRow(saved.quiz))) shown = shownOf(saved.quiz, sessionId)
      else notice(NOTICES.noSurface)
    } finally {
      if (preparing === mine) preparing = undefined
    }
  }

  // The quiz moves past question `index`, if it still stands where the attempt `attemptId` left it; a
  // pause or a takeover that came meanwhile is kept. The next question shows only in a live view (SPEC 7), and
  // counts as shown in the session the answer was sent in (`sentIn`): after a /clear, the new one never saw it.
  // On the last question the commit leaves pending first, then active.json is cleared: a crash in between
  // leaves a quiz whose attempt is found in the log.
  const advance = async (quiz: ActiveQuiz, index: number, attemptId: string, isRowShown: boolean, sentIn: string) => {
    const sessionId = deps.sessionId()
    const isMine = (onDisk: ActiveQuiz | null): onDisk is ActiveQuiz =>
      isAt(onDisk, quiz, index) && onDisk.attempt?.id === attemptId

    if (index < 2) {
      let isFound = false
      const moved = await deps.line(() =>
        deps.updateActive(onDisk => {
          if (!isMine(onDisk)) return onDisk
          isFound = true
          return { ...onDisk, current: index + 1, held: null, attempt: null }
        }),
      )
      if (moved?.notice !== undefined) notice(moved.notice)
      if (moved === undefined || (isFound && !moved.isSaved)) {
        notice(NOTICES.saveFailed)
        return
      }
      const now = moved.quiz
      const view = viewOf(now, sessionId)
      setView(view)
      if (!isFound || now === null || view !== 'live' || !isRowShown) return
      if (await show(questionRow(now))) shown = shownOf(now, sentIn)
      else notice(NOTICES.noSurface)
      return
    }

    const completed = await deps.line(() => deps.updateQueue(queue => completeCommit(queue, quiz.commit)))
    if (completed?.notice !== undefined) notice(completed.notice)
    const isCompleted = completed !== undefined &&
      (completed.isSaved || (!completed.isChanged && completed.notice === undefined))

    let isFound = false
    const cleared = await deps.line(() =>
      deps.updateActive(onDisk => {
        if (!isMine(onDisk)) return onDisk
        isFound = true
        return null
      }),
    )
    if (cleared?.notice !== undefined) notice(cleared.notice)
    if (cleared === undefined || (isFound && !cleared.isSaved)) {
      notice(NOTICES.saveFailed)
      return
    }
    if (!isFound) {
      setView(viewOf(cleared.quiz, sessionId))
      return
    }
    shown = undefined
    setView('none')
    notice(isCompleted ? NOTICES.finished : NOTICES.finishedPending)
  }

  // A grade lands (SPEC 6, 9; P6): the attempt's id and date are saved first, then the log line is written,
  // the grade shown, and the quiz moved on. Applied only to the quiz and question it was asked for; if the
  // quiz changed meanwhile (skipped, moved on, replaced) the attempt is still logged and shown, and nothing
  // else changes.
  const land = async (
    quiz: ActiveQuiz, index: number, text: string, graded: Landed, attempt: { id: string; date: string }, sentIn: string,
  ) => {
    let isRead = false
    let isFound = false
    const marked = await deps.line(() =>
      deps.updateActive(onDisk => {
        isRead = true
        if (!isAt(onDisk, quiz, index)) return onDisk
        isFound = true
        if (onDisk.attempt?.id === attempt.id && onDisk.attempt.date === attempt.date) return onDisk
        return { ...onDisk, attempt }
      }),
    )
    if (marked?.notice !== undefined) notice(marked.notice)
    const applies = marked !== undefined && isAt(marked.quiz, quiz, index) && marked.quiz.attempt?.id === attempt.id
    // Not saved: nothing is shown, and the answer stays unsent for the next /quiz.
    if (marked === undefined || !isRead || (isFound && !applies)) {
      notice(NOTICES.saveFailed)
      return
    }

    await appendLog(toAttempt(quiz, index, text, graded, attempt))
    const isRowShown = await show(gradeRow(quiz, index,
      graded.kind === 'graded' ? graded.score : null, graded.kind === 'graded' ? graded.gap : null))
    if (!isRowShown) notice(NOTICES.rowNotShown)
    if (!applies) {
      setView(viewOf(marked.quiz, deps.sessionId()))
      return
    }
    await advance(quiz, index, attempt.id, isRowShown, sentIn)
  }

  // An answer saved as unsent goes to the grader, off the line. The attempt is dated when it is sent; `saved`
  // is the attempt saved before a crash: graded again, it keeps its id and date.
  const gradeHeld = async (quiz: ActiveQuiz, text: string, sentIn: string, saved?: { id: string; date: string }) => {
    const index = quiz.current
    const sentAt = deps.now()
    const graded = await grade(quiz, index, text)
    if (graded.kind === 'unavailable') {
      notice(NOTICES.gradeUnavailable)
      return
    }
    await land(quiz, index, text, graded, saved ?? { id: deps.newId(), date: sentAt }, sentIn)
  }

  // D8: an attempt saved before a crash is looked up in the log by its id first. Found: its grade is shown
  // and the quiz moves on, with no model call. Not found: the held answer is graded again under that id.
  const resolveLogged = async (quiz: ActiveQuiz, text: string, attempt: { id: string; date: string }, sentIn: string) => {
    const index = quiz.current
    const logged = await findLogged(attempt)
    if (logged === undefined) {
      await gradeHeld(quiz, text, sentIn, attempt)
      return
    }
    const isRowShown = await show(gradeRow(quiz, index, logged.score, logged.gap))
    if (!isRowShown) notice(NOTICES.rowNotShown)
    await advance(quiz, index, attempt.id, isRowShown, sentIn)
  }

  // One answer, send or resend: decided and saved in one step on the line, from what is on disk then.
  // Gives back 'start' when an answer met no quiz (and no stale view): the caller starts one.
  const ask = async (asked: Ask): Promise<'start' | undefined> => {
    const sessionId = deps.sessionId()
    let plan: Plan | undefined
    const read = await deps.line(() =>
      deps.updateActive(onDisk => {
        // What another session was shown says nothing about a typed answer; send and resend grade what is held.
        const seen = asked.kind === 'answer' && shown?.sessionId !== sessionId ? undefined : shown
        if (seen !== undefined &&
          (onDisk === null || onDisk.startedAt !== seen.startedAt || onDisk.commit.hash !== seen.hash ||
            onDisk.current !== seen.current)) {
          plan = { kind: 'stale' }
          return onDisk
        }
        if (onDisk === null) {
          plan = { kind: 'none' }
          return onDisk
        }
        if (asked.kind === 'answer' && seen === undefined) {
          plan = { kind: 'unseen' }
          return onDisk
        }
        const held = onDisk.held
        const resumed = resume(onDisk, sessionId)
        if (onDisk.attempt !== null && held?.kind === 'unsent') {
          plan = { kind: 'logged', quiz: resumed, text: held.text, attempt: onDisk.attempt }
          return resumed
        }
        let next: Held
        if (asked.kind === 'answer') {
          if (held?.kind === 'draft') next = { kind: 'unsent', text: `${held.text}\n${asked.text}` }
          else if (looksCutOff(asked.text, onDisk.questions[onDisk.current]!.qtype)) next = { kind: 'draft', text: asked.text }
          else next = { kind: 'unsent', text: asked.text }
        } else if (asked.kind === 'send') {
          if (held === null) {
            plan = { kind: 'noDraft' }
            return onDisk
          }
          next = held.kind === 'unsent' ? held : { kind: 'unsent', text: held.text }
        } else {
          if (held?.kind !== 'unsent') {
            plan = { kind: 'idle' }
            return onDisk
          }
          next = held
        }
        const quiz = next === held ? resumed : { ...resumed, held: next }
        plan = next.kind === 'draft' ? { kind: 'draft', quiz } : { kind: 'grade', quiz, text: next.text }
        return quiz
      }),
    )
    if (read === undefined) {
      notice(NOTICES.failed)
      return undefined
    }
    if (read.notice !== undefined) notice(read.notice)
    if (plan === undefined) return undefined // active.json could not be read or written: said in its notice

    switch (plan.kind) {
      case 'stale':
        notice(NOTICES.staleView)
        return undefined
      case 'none':
        if (asked.kind === 'answer') return read.notice === undefined ? 'start' : undefined
        notice(NOTICES.noQuiz)
        return undefined
      case 'unseen':
        // Shown as /quiz shows it (resumed, taken over), but an unsent answer is not sent.
        if (read.quiz !== null) await showQuiz(read.quiz)
        notice(NOTICES.answerAgain)
        return undefined
      case 'noDraft':
        notice(NOTICES.noDraft)
        return undefined
      case 'idle':
        return undefined
    }

    // Saved, or nothing needed saving.
    if (read.quiz !== plan.quiz) {
      notice(NOTICES.saveFailed)
      return undefined
    }
    shown = shownOf(plan.quiz, sessionId)
    setView(viewOf(plan.quiz, sessionId))

    if (plan.kind === 'draft') {
      if (!(await show(questionRow(plan.quiz)))) notice(NOTICES.noSurface)
      return undefined
    }
    if (plan.kind === 'logged') {
      await resolveLogged(plan.quiz, plan.text, plan.attempt, sessionId)
      if (asked.kind === 'answer') notice(NOTICES.notGraded)
      return undefined
    }
    await gradeHeld(plan.quiz, plan.text, sessionId)
    return undefined
  }

  // One answer at a time: `isBusy` is set before the first await and cleared however it ends.
  const exclusive = async <T>(run: () => Promise<T>): Promise<T> => {
    isBusy = true
    try {
      return await run()
    } finally {
      isBusy = false
    }
  }

  // bare /quiz with an unsent answer: the question and the answer shown first (no surface: no model call),
  // then the answer sent again, with no cut-off check.
  const resend = async (quiz: ActiveQuiz) => {
    if (isBusy) {
      notice(NOTICES.grading)
      return
    }
    await exclusive(async () => {
      const sessionId = deps.sessionId()
      if (!(await show(questionRow(quiz)))) {
        notice(NOTICES.noSurface)
        return
      }
      shown = shownOf(quiz, sessionId)
      await ask({ kind: 'resend' })
    })
  }

  return {
    isPreparing: () => preparing !== undefined,

    isGrading: () => isBusy,

    notePause: () => {
      if (preparing !== undefined) preparing.isPauseAsked = true
    },

    bare: async () => {
      try {
        if (preparing !== undefined) {
          notice(NOTICES.preparing)
          return
        }
        if (isBusy) {
          notice(NOTICES.grading)
          return
        }
        const read = await deps.line(() => deps.updateActive(quiz => quiz))
        if (read === undefined) {
          notice(NOTICES.failed)
          return
        }
        if (read.notice !== undefined) notice(read.notice)
        if (read.quiz !== null) {
          if (read.quiz.held?.kind === 'unsent') await resend(read.quiz)
          else await showQuiz(read.quiz)
          return
        }
        // Unreadable, or corrupt (copied aside or not): said in the notice; /quiz again starts afresh.
        if (read.notice !== undefined || read.isUnreadable === true) return
        await start()
      } catch {
        notice(NOTICES.failed)
      }
    },

    // Echoed first, in a row: with no surface nothing is saved or graded, and the notice says to retype it.
    // While a quiz is being prepared or another answer graded, it is refused (P5, D4). On a stale view it is
    // refused; with no view yet, the question is shown and the text is not graded.
    answer: async (text: string) => {
      try {
        if (!(await show(echoRow(text)))) {
          notice(NOTICES.noSurfaceAnswer)
          return
        }
        if (preparing !== undefined || isBusy) {
          notice(NOTICES.busy)
          return
        }
        const next = await exclusive(() => ask({ kind: 'answer', text }))
        if (next !== 'start') return
        notice(NOTICES.answerNoQuiz)
        await start()
      } catch {
        notice(NOTICES.failed)
      }
    },

    send: async () => {
      try {
        if (preparing !== undefined) {
          notice(NOTICES.preparing)
          return
        }
        if (isBusy) {
          notice(NOTICES.grading)
          return
        }
        await exclusive(() => ask({ kind: 'send' }))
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
        shown = undefined
        setView('none')
        notice(NOTICES.skipped)
      } catch {
        notice(NOTICES.failed)
      }
    },
  }
}
