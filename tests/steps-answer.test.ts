import { describe, expect, test } from 'claude-code/testing'

import type { ActiveQuiz } from '../hooks/active.ts'
import { toAttempt } from '../hooks/quiz.ts'
import { NOTICES } from '../hooks/steps.ts'
import { CANARY, DRAFT, HASH, quizOf, UNSENT } from './quiz-fixture.ts'
import { ANOTHER, drain, ENTRY, GAP, gateOf, harness, NOW, OTHER, QUESTIONS } from './steps-harness.ts'
import type { Harness, Options } from './steps-harness.ts'
import { DATA, QUEUE, SESSION } from './world.ts'

// 3i3b: answering (SPEC 4, 6, 7, 8, 9). Order that keeps a crash safe: the answer is saved unsent, graded off
// the line, then the attempt's id is saved, the log appended, the quiz advanced; on the last question the
// commit leaves pending BEFORE active.json is cleared. A grade applies only to the quiz and question it was
// asked for (P6); an answer typed against a question this session no longer sees is refused and echoed,
// never graded against another question, and with no view in memory (a new process) an answer is never
// graded: the question is shown first. Every private string in the fixture starts with CANARY.

const ANSWER = 'CANARY-ANS the delay doubles so the server can recover.'
const PAUSED_AT = '2026-12-01T10:00:00.000Z'
const LOGGED_AT = '2026-12-01T09:00:00.000Z'
const LOGGED_GAP = 'CANARY-LOGGAP the jitter is never mentioned; see src/upload.ts:20'
const KP = (index: number) => QUESTIONS[index]!.keyPoints

// A quiz whose attempt was saved before a crash, the answer still held unsent; and that attempt as logged.
const crashed = (): ActiveQuiz => quizOf({ held: UNSENT, attempt: { id: 'attempt-old', date: LOGGED_AT } })
const loggedAttempt = () => toAttempt(crashed(), 1, UNSENT.text,
  { kind: 'graded', score: 2, gap: LOGGED_GAP, codeRefs: ['src/upload.ts:20'] }, { id: 'attempt-old', date: LOGGED_AT })

// No row shows a question's key points before that question was attempted (graded, or found in the log).
const expectNoEarlyKeyPoint = (h: Harness, attempted: number[] = []) => {
  for (const { text, graded } of h.shownAt) {
    QUESTIONS.forEach((question, index) => {
      if (graded.includes(index) || attempted.includes(index)) return
      for (const point of question.keyPoints) expect(text.includes(point)).toBe(false)
    })
  }
  for (const text of h.notices) expect(text.includes(CANARY)).toBe(false)
}

// A quiz this session has shown (bare /quiz, as the person would have), then on disk as `quiz` stands: a held
// answer, a pause or an attempt saved before a crash is written there under the same quiz and question, so
// the view still matches. What the show recorded is cleared.
const shownHarness = async (quiz: ActiveQuiz, options: Options = {}) => {
  const h = await harness({
    pending: [ENTRY], ...options,
    quiz: { ...quiz, sessionId: SESSION, isPaused: false, pausedAt: null, held: null, attempt: null },
  })
  await h.steps.bare()
  h.writeElsewhere(quiz)
  for (const list of [h.rows, h.notices, h.views, h.events, h.shownAt, h.fs.writes] as unknown[][]) list.length = 0
  return h
}

const gradeRows = (h: Harness, index: number) => h.rows.filter(row => KP(index).every(point => row.includes(point)))

describe('answer: the usual path, a running quiz', () => {
  test('1. echoed, saved unsent BEFORE the grader, then the attempt saved BEFORE the log, then advanced', async () => {
    const h = await shownHarness(quizOf())
    await h.steps.answer(ANSWER)

    expect(h.rows[0]!.includes(ANSWER)).toBe(true)
    expect(h.grades.length).toBe(1)
    expect(h.grades[0]!.index).toBe(1)
    expect(h.grades[0]!.answer).toBe(ANSWER)
    expect(h.grades[0]!.onDisk?.held).toEqual({ kind: 'unsent', text: ANSWER })
    expect(h.appended.length).toBe(1)
    expect(h.appended[0]!.onDisk?.attempt).toEqual({ id: 'attempt-1', date: NOW })
    expect(h.appended[0]!.onDisk?.current).toBe(1)
    expect(h.events.filter(event => event !== 'show' && event !== 'findLogged')).toEqual(['grade', 'log'])
    const quiz = h.active()?.quiz
    expect(quiz?.current).toBe(2)
    expect(quiz?.held).toBe(null)
    expect(quiz?.attempt).toBe(null)
    expect(h.notices).toEqual([])
  })

  test('2. the grade row holds the score, the gap and that question\'s key points; then the next question; live', async () => {
    const h = await shownHarness(quizOf())
    await h.steps.answer(ANSWER)

    const graded = gradeRows(h, 1)
    expect(graded.length).toBe(1)
    expect(graded[0]!.includes('Score: 1/2')).toBe(true)
    expect(graded[0]!.includes(GAP)).toBe(true)
    for (const point of [...KP(0), ...KP(2)]) expect(h.rows.some(row => row.includes(point))).toBe(false)
    const next = h.rows.findIndex(row => row.includes(QUESTIONS[2]!.question) && row.includes('Question 3 of 3'))
    expect(next > h.rows.indexOf(graded[0]!)).toBe(true)
    expect(h.views.at(-1)).toBe('live')
  })

  test('3. the log line: the saved id, the question, the answer, the score and the gap', async () => {
    const h = await shownHarness(quizOf())
    await h.steps.answer(ANSWER)

    const log = await h.log()
    expect(log.length).toBe(1)
    expect(log[0]).toEqual({
      v: 1, id: 'attempt-1', date: NOW, repo: 'C:/work/foo', repoName: 'foo', commit: HASH,
      subject: 'Add retry to the uploader', qtype: 'concept', concept: 'backoff', question: QUESTIONS[1]!.question,
      answer: ANSWER, score: 1, gap: GAP, codeRefs: ['src/upload.ts:20'],
    })
  })

  test('4. ungraded: logged with score and gap null, the key points still shown, the quiz moves on', async () => {
    const h = await shownHarness(quizOf())
    h.control.graded = { kind: 'ungraded', reasons: ['quote-missing'] }
    await h.steps.answer(ANSWER)

    const log = await h.log()
    expect(log.length).toBe(1)
    expect(log[0]!.score).toBe(null)
    expect(log[0]!.gap).toBe(null)
    expect(log[0]!.codeRefs).toEqual([])
    const graded = gradeRows(h, 1)
    expect(graded.length).toBe(1)
    expect(graded[0]!.includes('Score: not graded')).toBe(true)
    expect(h.active()?.quiz?.current).toBe(2)
  })

  test('5. the grader could not be reached: nothing shown or logged, same question, the answer kept unsent', async () => {
    const h = await shownHarness(quizOf())
    h.control.graded = { kind: 'unavailable', reason: 'api-error' }
    await h.steps.answer(ANSWER)

    expect(await h.log()).toEqual([])
    expect(h.appended).toEqual([])
    const quiz = h.active()?.quiz
    expect(quiz?.current).toBe(1)
    expect(quiz?.held).toEqual({ kind: 'unsent', text: ANSWER })
    expect(quiz?.attempt).toBe(null)
    expect(h.notices).toEqual([NOTICES.gradeUnavailable])
    expectNoEarlyKeyPoint(h)
  })

  test('6. the log write is refused: its notice, and the quiz still moves on', async () => {
    const h = await shownHarness(quizOf())
    h.failing.add(`${DATA}/log`)
    await h.steps.answer(ANSWER)

    expect(h.appended.length).toBe(1)
    expect(await h.log()).toEqual([])
    expect(h.notices.length).toBe(1)
    expect(h.notices[0]!.includes('log')).toBe(true)
    expect(h.active()?.quiz?.current).toBe(2)
  })

  test('7. no surface for the echo: a notice that says to retype it; no grader, nothing written', async () => {
    const h = await shownHarness(quizOf())
    h.control.isPlaced = false
    await h.steps.answer(ANSWER)

    expect(h.notices).toEqual([NOTICES.noSurfaceAnswer])
    expect(/retype/i.test(String(NOTICES.noSurfaceAnswer))).toBe(true)
    expect(h.grades).toEqual([])
    expect(h.fs.writes).toEqual([])
  })
})

describe('answer: the cut-off check and the held draft', () => {
  test('8. an answer that looks cut off is held as a draft: saved, shown with the question; not graded', async () => {
    const h = await shownHarness(quizOf())
    const cut = 'CANARY-CUT it backs off because'
    await h.steps.answer(cut)

    expect(h.grades).toEqual([])
    expect(h.active()?.quiz?.held).toEqual({ kind: 'draft', text: cut })
    expect(h.active()?.quiz?.current).toBe(1)
    const draftRow = (text: string) => text.includes(cut) && text.includes(QUESTIONS[1]!.question) && text.includes('/quiz send')
    expect(h.rows.some(draftRow)).toBe(true)
    expect(await h.log()).toEqual([])
    expect(h.views.at(-1)).toBe('live')
    expectNoEarlyKeyPoint(h)
  })

  test('9. the check reads the current question\'s type: a CONCEPT phrase is graded, a WHY line without a stop is held', async () => {
    const phrase = 'CANARY-PHRASE exponential backoff'
    const concept = await shownHarness(quizOf({ current: 1 }))
    await concept.steps.answer(phrase)
    expect(concept.grades.map(call => call.answer)).toEqual([phrase])

    const why = await shownHarness(quizOf({ current: 0 }))
    await why.steps.answer(phrase)
    expect(why.grades).toEqual([])
    expect(why.active()?.quiz?.held).toEqual({ kind: 'draft', text: phrase })
  })

  test('10. with a draft held, more text joins it on a new line and the whole is graded, with no cut-off check', async () => {
    const h = await shownHarness(quizOf({ held: DRAFT }))
    const more = 'CANARY-MORE the server needs time and'
    await h.steps.answer(more)

    expect(h.grades.map(call => call.answer)).toEqual([`${DRAFT.text}\n${more}`])
    expect(h.grades[0]!.onDisk?.held).toEqual({ kind: 'unsent', text: `${DRAFT.text}\n${more}` })
    expect(h.active()?.quiz?.current).toBe(2)
  })

  test('11. with an unsent answer held, new text replaces it; new text that looks cut off becomes the draft', async () => {
    const whole = 'CANARY-NEW a complete replacement.'
    const replaced = await shownHarness(quizOf({ held: UNSENT }))
    await replaced.steps.answer(whole)
    expect(replaced.grades.map(call => call.answer)).toEqual([whole])

    const cut = 'CANARY-NEW it waits because'
    const drafted = await shownHarness(quizOf({ held: UNSENT }))
    await drafted.steps.answer(cut)
    expect(drafted.grades).toEqual([])
    expect(drafted.active()?.quiz?.held).toEqual({ kind: 'draft', text: cut })
  })

  test('12. a multi-line answer and "I don\'t know" are never held', async () => {
    const lines = 'CANARY-ML first line and\nsecond line,'
    const multi = await shownHarness(quizOf({ current: 0 }))
    await multi.steps.answer(lines)
    expect(multi.grades.map(call => call.answer)).toEqual([lines])

    const idk = await shownHarness(quizOf({ current: 0 }))
    await idk.steps.answer("I don't know")
    expect(idk.grades.map(call => call.answer)).toEqual(["I don't know"])
  })
})

describe('send and resend', () => {
  test('13. /quiz send grades the held draft exactly as it is', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf({ held: DRAFT }) })
    await h.steps.send()
    expect(h.grades.map(call => call.answer)).toEqual([DRAFT.text])
    expect(h.active()?.quiz?.current).toBe(2)
    expect(h.active()?.quiz?.held).toBe(null)
  })

  test('14. /quiz send with nothing held: a notice; nothing written, no grader', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf() })
    await h.steps.send()
    expect(h.notices).toEqual([NOTICES.noDraft])
    expect(h.fs.writes).toEqual([])
    expect(h.grades).toEqual([])
  })

  test('15. bare /quiz, or /quiz send, with an unsent answer sends it again, with no cut-off check', async () => {
    const held = { kind: 'unsent', text: 'CANARY-UNSENT it waits because' } as const
    const bare = await harness({ pending: [ENTRY], quiz: quizOf({ held }) })
    await bare.steps.bare()
    expect(bare.grades.map(call => call.answer)).toEqual([held.text])
    expect(bare.active()?.quiz?.current).toBe(2)

    const send = await harness({ pending: [ENTRY], quiz: quizOf({ held }) })
    await send.steps.send()
    expect(send.grades.map(call => call.answer)).toEqual([held.text])
    expect(send.notices.includes(NOTICES.noDraft)).toBe(false)
  })
})

describe('resend after a crash: the saved attempt is looked up in the log first (D8)', () => {
  test('16. already logged: the logged grade is shown with the key points, the quiz moves on; no grader, no second line', async () => {
    const h = await harness({ pending: [ENTRY], quiz: crashed(), logged: [loggedAttempt()] })
    await h.steps.bare()

    expect(h.grades).toEqual([])
    expect((await h.log()).length).toBe(1)
    const graded = gradeRows(h, 1)
    expect(graded.length).toBe(1)
    expect(graded[0]!.includes('Score: 2/2')).toBe(true)
    expect(graded[0]!.includes(LOGGED_GAP)).toBe(true)
    const quiz = h.active()?.quiz
    expect(quiz?.current).toBe(2)
    expect(quiz?.held).toBe(null)
    expect(quiz?.attempt).toBe(null)
    expectNoEarlyKeyPoint(h, [1])
  })

  test('17. saved but not logged: graded again and logged once, under the SAME id and date', async () => {
    const h = await harness({ pending: [ENTRY], quiz: crashed() })
    await h.steps.bare()

    expect(h.grades.map(call => call.answer)).toEqual([UNSENT.text])
    const log = await h.log()
    expect(log.length).toBe(1)
    expect(log[0]!.id).toBe('attempt-old')
    expect(log[0]!.date).toBe(LOGGED_AT)
    expect(h.active()?.quiz?.current).toBe(2)
  })

  test('18. already logged, new text typed: the logged grade shown, the quiz moves on; the text echoed, NOT graded', async () => {
    const h = await shownHarness(crashed(), { logged: [loggedAttempt()] })
    const typed = 'CANARY-NEWTEXT something else entirely.'
    await h.steps.answer(typed)

    expect(h.grades).toEqual([])
    expect((await h.log()).length).toBe(1)
    expect(gradeRows(h, 1).length).toBe(1)
    expect(h.rows.some(row => row.includes(typed))).toBe(true)
    expect(h.notices.includes(NOTICES.notGraded)).toBe(true)
    expect(h.active()?.quiz?.current).toBe(2)
  })

  test('45. saved but not logged, new text typed: the saved answer graded under its id and date; the text echoed, NOT graded', async () => {
    const h = await shownHarness(crashed())
    const typed = 'CANARY-NEWTEXT something else entirely.'
    await h.steps.answer(typed)

    expect(h.grades.map(call => call.answer)).toEqual([UNSENT.text])
    const log = await h.log()
    expect(log.length).toBe(1)
    expect(log[0]!.id).toBe('attempt-old')
    expect(log[0]!.date).toBe(LOGGED_AT)
    expect(log[0]!.answer).toBe(UNSENT.text)
    expect(h.rows.some(row => row.includes(typed))).toBe(true)
    expect(h.notices.includes(NOTICES.notGraded)).toBe(true)
    expect(h.active()?.quiz?.current).toBe(2)
  })
})

describe('answer: a paused quiz, another session\'s, none', () => {
  test('19. an answer to a paused quiz resumes it and is graded (SPEC 7)', async () => {
    const h = await shownHarness(quizOf({ isPaused: true, pausedAt: PAUSED_AT }))
    await h.steps.answer(ANSWER)
    expect(h.grades.map(call => call.index)).toEqual([1])
    const quiz = h.active()?.quiz
    expect(quiz?.isPaused).toBe(false)
    expect(quiz?.pausedAt).toBe(null)
    expect(quiz?.current).toBe(2)
    expect(h.views.at(-1)).toBe('live')
  })

  test('20. no view in memory: the question is shown (taken over, as /quiz does), the text echoed, NOT graded; the next answer is', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf({ sessionId: OTHER }) })
    await h.steps.answer(ANSWER)

    expect(h.grades).toEqual([])
    expect(h.rows[0]!.includes(ANSWER)).toBe(true)
    expect(h.rows.some(row => row.includes(QUESTIONS[1]!.question) && row.includes('Question 2 of 3'))).toBe(true)
    expect(h.notices).toEqual([NOTICES.answerAgain])
    expect(h.active()?.quiz?.sessionId).toBe(SESSION)
    expect(h.active()?.quiz?.held).toBe(null)
    expect(h.views.at(-1)).toBe('live')
    expect(await h.log()).toEqual([])
    await h.steps.answer(ANSWER)
    expect(h.grades.map(call => call.index)).toEqual([1])
    expect(h.active()?.quiz?.current).toBe(2)
    expectNoEarlyKeyPoint(h)

    // An unsent answer on disk is not sent either, nor replaced.
    const unsent = await harness({ pending: [ENTRY], quiz: quizOf({ held: UNSENT }) })
    await unsent.steps.answer(ANSWER)
    expect(unsent.grades).toEqual([])
    expect(unsent.active()?.quiz?.held).toEqual(UNSENT)
    expect(unsent.notices).toEqual([NOTICES.answerAgain])
  })

  test('46. shown here, then taken over by another session at the same question: the answer takes it back and is graded', async () => {
    const h = await shownHarness(quizOf({ sessionId: OTHER }))
    await h.steps.answer(ANSWER)
    expect(h.grades.map(call => call.index)).toEqual([1])
    expect(h.active()?.quiz?.sessionId).toBe(SESSION)
    expect(h.active()?.quiz?.current).toBe(2)
    expect(h.views.at(-1)).toBe('live')
  })

  test('21. no quiz: one is started as bare /quiz starts it; the text is echoed with a notice and not graded', async () => {
    const h = await harness({ pending: [ENTRY], quiz: null })
    await h.steps.answer(ANSWER)

    expect(h.prepared).toEqual([ENTRY])
    expect(h.grades).toEqual([])
    expect(h.active()?.quiz?.current).toBe(0)
    expect(h.active()?.quiz?.held).toBe(null)
    expect(h.rows.some(row => row.includes(ANSWER))).toBe(true)
    expect(h.rows.some(row => row.includes(QUESTIONS[0]!.question))).toBe(true)
    expect(h.notices).toEqual([NOTICES.answerNoQuiz])
    expect(await h.log()).toEqual([])
  })
})

describe('answer while busy (P5, D4)', () => {
  test('22. while a quiz is being prepared: refused, echoed; nothing graded or written; the quiz still lands', async () => {
    const h = await harness({ pending: [ENTRY] })
    const { gate, open } = gateOf()
    h.control.gate = gate
    const started = h.steps.bare()
    await drain()
    await h.steps.answer(ANSWER)

    expect(h.notices).toEqual([NOTICES.busy])
    expect(h.rows.some(row => row.includes(ANSWER))).toBe(true)
    expect(h.grades).toEqual([])
    expect(h.activeWrites()).toEqual([])
    open()
    await started
    expect(h.active()?.quiz?.current).toBe(0)
    expect(h.active()?.quiz?.held).toBe(null)
  })

  test('23. while an answer is being graded: a second one is refused and echoed; one grader call', async () => {
    const h = await shownHarness(quizOf())
    const { gate, open } = gateOf()
    h.control.gradeGate = gate
    const first = h.steps.answer(ANSWER)
    await drain()
    const second = 'CANARY-SECOND another try.'
    await h.steps.answer(second)

    expect(h.notices).toEqual([NOTICES.busy])
    expect(h.rows.some(row => row.includes(second))).toBe(true)
    open()
    await first
    expect(h.grades.map(call => call.answer)).toEqual([ANSWER])
    expect(h.active()?.quiz?.current).toBe(2)
    expect(h.active()?.quiz?.held).toBe(null)
  })

  test('24. bare /quiz and /quiz send while grading: a notice, nothing read, no second call; isGrading only while it runs', async () => {
    const h = await shownHarness(quizOf())
    const { gate, open } = gateOf()
    h.control.gradeGate = gate
    expect(h.steps.isGrading()).toBe(false)
    const first = h.steps.answer(ANSWER)
    await drain()
    expect(h.steps.isGrading()).toBe(true)
    let reads = 0
    h.control.onUpdateActive = () => { reads++ }
    await h.steps.bare()
    await h.steps.send()
    h.control.onUpdateActive = undefined
    expect(reads).toBe(0) // neither puts an active.json step on the line while grading
    expect(h.notices).toEqual([NOTICES.grading, NOTICES.grading])
    open()
    await first
    expect(h.grades.length).toBe(1)
    expect(h.steps.isGrading()).toBe(false)

    const failed = await shownHarness(quizOf())
    failed.control.gradeThrows = true
    await failed.steps.answer(ANSWER)
    expect(failed.steps.isGrading()).toBe(false)
    expect(failed.active()?.quiz?.held).toEqual({ kind: 'unsent', text: ANSWER })
  })
})

describe('the grade lands after the quiz changed (P6)', () => {
  test('25. paused while grading: applied, the pause kept; the grade shown, the next question waits; view paused', async () => {
    const h = await shownHarness(quizOf())
    h.control.onGrade = () => h.writeElsewhere({ ...h.active()!.quiz!, isPaused: true, pausedAt: PAUSED_AT })
    await h.steps.answer(ANSWER)

    const quiz = h.active()?.quiz
    expect(quiz?.current).toBe(2)
    expect(quiz?.isPaused).toBe(true)
    expect(quiz?.pausedAt).toBe(PAUSED_AT)
    expect(quiz?.held).toBe(null)
    expect(gradeRows(h, 1).length).toBe(1)
    expect(h.rows.some(row => row.includes(QUESTIONS[2]!.question))).toBe(false)
    expect(h.views.at(-1)).toBe('paused')
  })

  test('26. taken over by another session while grading: applied, theirs kept; the next question not shown here', async () => {
    const h = await shownHarness(quizOf())
    h.control.onGrade = () => h.writeElsewhere({ ...h.active()!.quiz!, sessionId: OTHER })
    await h.steps.answer(ANSWER)

    const quiz = h.active()?.quiz
    expect(quiz?.current).toBe(2)
    expect(quiz?.sessionId).toBe(OTHER)
    expect(gradeRows(h, 1).length).toBe(1)
    expect(h.rows.some(row => row.includes(QUESTIONS[2]!.question))).toBe(false)
    expect(h.views.at(-1)).toBe('paused')
  })

  test('27. skipped while grading: logged under a fresh id and shown; no quiz comes back, the queue untouched', async () => {
    const h = await shownHarness(quizOf())
    h.control.onGrade = () => h.writeElsewhere(null)
    await h.steps.answer(ANSWER)

    expect(h.active()?.quiz).toBe(null)
    const log = await h.log()
    expect(log.length).toBe(1)
    expect(log[0]!.id).toBe('attempt-1')
    expect(gradeRows(h, 1).length).toBe(1)
    expect(h.queueWrites()).toEqual([])
  })

  test('28. moved on by another session while grading: logged and shown; active.json left as they wrote it', async () => {
    const h = await shownHarness(quizOf())
    const theirs = quizOf({ sessionId: OTHER, current: 2 })
    h.control.onGrade = () => h.writeElsewhere(theirs)
    await h.steps.answer(ANSWER)

    expect(h.active()?.quiz).toEqual(theirs)
    expect((await h.log()).length).toBe(1)
    expect(gradeRows(h, 1).length).toBe(1)
  })

  test('29. another quiz on disk by the time it lands: logged and shown; the other quiz untouched', async () => {
    const h = await shownHarness(quizOf())
    const theirs = quizOf({ sessionId: OTHER, startedAt: '2026-12-02T09:30:00.000Z' })
    h.control.onGrade = () => h.writeElsewhere(theirs)
    await h.steps.answer(ANSWER)

    expect(h.active()?.quiz).toEqual(theirs)
    expect((await h.log()).length).toBe(1)
    expect(gradeRows(h, 1).length).toBe(1)
  })

  test('30. no surface when it lands: still logged and moved on; a notice says the row could not be shown', async () => {
    const h = await shownHarness(quizOf())
    h.control.onGrade = () => { h.control.isPlaced = false }
    await h.steps.answer(ANSWER)

    expect((await h.log()).length).toBe(1)
    expect(h.active()?.quiz?.current).toBe(2)
    expect(h.notices).toEqual([NOTICES.rowNotShown])
  })
})

describe('an answer against a question this session no longer sees', () => {
  test('31. shown Q2 here, moved to Q3 elsewhere: refused and echoed; not graded, nothing written', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf() })
    await h.steps.bare()
    h.writeElsewhere(quizOf({ sessionId: OTHER, current: 2 }))
    h.fs.writes.length = 0
    const stale = 'CANARY-STALE the answer to question 2.'
    await h.steps.answer(stale)

    expect(h.grades).toEqual([])
    expect(h.fs.writes).toEqual([])
    expect(h.rows.at(-1)!.includes(stale)).toBe(true)
    expect(h.notices).toEqual([NOTICES.staleView])
    expectNoEarlyKeyPoint(h)
  })

  test('32. shown here, finished elsewhere: refused and echoed; no new quiz is started', async () => {
    const h = await harness({ pending: [ANOTHER], quiz: quizOf() })
    await h.steps.bare()
    h.writeElsewhere(null)
    await h.steps.answer(ANSWER)

    expect(h.grades).toEqual([])
    expect(h.prepared).toEqual([])
    expect(h.events.includes('takeNext')).toBe(false)
    expect(h.active()?.quiz).toBe(null)
    expect(h.rows.at(-1)!.includes(ANSWER)).toBe(true)
    expect(h.notices).toEqual([NOTICES.staleView])
  })

  test('33. shown here, replaced by another quiz at the same question: refused and echoed', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf() })
    await h.steps.bare()
    const theirs = quizOf({ sessionId: OTHER, startedAt: '2026-12-02T09:30:00.000Z' })
    h.writeElsewhere(theirs)
    await h.steps.answer(ANSWER)

    expect(h.grades).toEqual([])
    expect(h.active()?.quiz).toEqual(theirs)
    expect(h.notices).toEqual([NOTICES.staleView])
  })

  test('34. the question shown is still the one on disk: graded as usual', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf() })
    await h.steps.bare()
    await h.steps.answer(ANSWER)
    expect(h.grades.map(call => call.index)).toEqual([1])
    expect(h.notices).toEqual([])
  })

  test('35. /quiz send on a stale view: refused; the draft on disk is not graded against the wrong question', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf({ held: DRAFT }) })
    await h.steps.bare()
    h.writeElsewhere(quizOf({ sessionId: OTHER, current: 2, held: { kind: 'draft', text: 'CANARY-THEIRS for Q3 and' } }))
    h.fs.writes.length = 0
    await h.steps.send()

    expect(h.grades).toEqual([])
    expect(h.fs.writes).toEqual([])
    expect(h.notices).toEqual([NOTICES.staleView])
  })

  test('44. restart: another session moved the quiz on, then this one restarts and answers: not graded; the current question shown', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf() })
    await h.steps.bare() // question 2 shown before the restart
    h.writeElsewhere(quizOf({ sessionId: OTHER, current: 2 }))
    const restarted = h.fresh()
    const typed = 'CANARY-RESTART the answer to question 2.'
    await restarted.answer(typed)

    expect(h.grades).toEqual([])
    expect(h.rows.some(row => row.includes(typed))).toBe(true)
    expect(h.rows.at(-1)!.includes(QUESTIONS[2]!.question)).toBe(true)
    expect(h.rows.at(-1)!.includes('Question 3 of 3')).toBe(true)
    expect(h.notices).toEqual([NOTICES.answerAgain])
    expect(h.active()?.quiz?.current).toBe(2)
    expect(await h.log()).toEqual([])
    await restarted.answer(ANSWER)
    expect(h.grades.map(call => call.index)).toEqual([2])
    expectNoEarlyKeyPoint(h)
  })
})

describe('finish: the last question', () => {
  test('36. logged, then the commit leaves pending, THEN active.json is cleared; view none; a notice', async () => {
    const h = await shownHarness(quizOf({ current: 2 }))
    const atQueueWrite: (ActiveQuiz | null | undefined)[] = []
    h.control.onUpdateQueue = () => { atQueueWrite.push(h.active()?.quiz) }
    await h.steps.answer(ANSWER)

    expect((await h.log()).length).toBe(1)
    expect((await h.queue()).pending).toEqual([])
    expect(atQueueWrite.length).toBe(1)
    expect(atQueueWrite[0]?.current).toBe(2)
    expect(h.active()?.quiz).toBe(null)
    expect(gradeRows(h, 2).length).toBe(1)
    expect(h.views.at(-1)).toBe('none')
    expect(h.notices).toEqual([NOTICES.finished])
  })

  test('37. the last grade lands while paused: the quiz still finishes', async () => {
    const h = await shownHarness(quizOf({ current: 2 }))
    h.control.onGrade = () => h.writeElsewhere({ ...h.active()!.quiz!, isPaused: true, pausedAt: PAUSED_AT })
    await h.steps.answer(ANSWER)

    expect(h.active()?.quiz).toBe(null)
    expect((await h.queue()).pending).toEqual([])
    expect(h.views.at(-1)).toBe('none')
  })

  test('38. the queue cannot be read: active.json still cleared, the queue\'s notice shown; the commit stays pending to retry', async () => {
    const h = await shownHarness(quizOf({ current: 2 }))
    h.fs.makeUnreadable(QUEUE)
    await h.steps.answer(ANSWER)

    expect(h.active()?.quiz).toBe(null)
    expect(h.notices.some(text => text.includes('queue.json'))).toBe(true)
    expect(h.queueWrites()).toEqual([])
    h.fs.makeReadable(QUEUE)
    expect((await h.queue()).pending).toEqual([ENTRY])
  })
})

describe('one at a time: file steps on the line, the grader off it', () => {
  test('39. the unsent save waits its turn on the line; nothing is graded before it', async () => {
    const h = await shownHarness(quizOf())
    const { gate, open } = gateOf()
    const before = h.line(() => gate)
    const answered = h.steps.answer(ANSWER)
    await drain()
    expect(h.activeWrites()).toEqual([])
    expect(h.grades).toEqual([])
    open()
    await before
    await answered
    expect(h.grades.length).toBe(1)
  })

  test('40. grading does not hold the line: a step queued meanwhile runs before the grade lands', async () => {
    const h = await shownHarness(quizOf())
    const { gate, open } = gateOf()
    h.control.gradeGate = gate
    const answered = h.steps.answer(ANSWER)
    await drain()
    expect(await h.line(async () => 'ran')).toBe('ran')
    expect(h.active()?.quiz?.current).toBe(1)
    open()
    await answered
    expect(h.active()?.quiz?.current).toBe(2)
  })

  test('41. the grade is saved on the line: a step queued while grading goes first', async () => {
    const h = await shownHarness(quizOf())
    const grading = gateOf()
    h.control.gradeGate = grading.gate
    const answered = h.steps.answer(ANSWER)
    await drain()
    const held = gateOf()
    const before = h.line(() => held.gate)
    grading.open()
    await drain()
    expect(h.active()?.quiz?.current).toBe(1)
    expect(h.active()?.quiz?.attempt).toBe(null)
    held.open()
    await before
    await answered
    expect(h.active()?.quiz?.current).toBe(2)
  })

  test('42. on the last question the queue write and the clear are each a step of their own on the line', async () => {
    const h = await shownHarness(quizOf({ current: 2 }))
    const { gate, open } = gateOf()
    let before: Promise<unknown> | undefined
    h.control.onUpdateQueue = () => { before ??= h.line(() => gate) }
    const answered = h.steps.answer(ANSWER)
    // The grade lands through the real log write first, so wait for the queue step to begin, not a set count.
    for (let i = 0; i < 20 && before === undefined; i++) await drain()
    await drain()
    expect((await h.queue()).pending).toEqual([])
    expect(h.active()?.quiz).not.toBe(null)
    open()
    await before
    await answered
    expect(h.active()?.quiz).toBe(null)
  })
})

describe('no leak', () => {
  test('43. a full run puts no quiz content in any notice, and no key point in a row before its question was attempted', async () => {
    const h = await harness({ pending: [ENTRY], quiz: quizOf({ current: 0 }) })
    await h.steps.bare()
    await h.steps.answer('CANARY-RUN it reuses the id because') // held as a draft
    await h.steps.send()
    h.control.graded = { kind: 'unavailable', reason: 'api-error' }
    await h.steps.answer('CANARY-RUN the server under load.')
    h.control.graded = { kind: 'ungraded', reasons: ['quote-missing'] }
    await h.steps.bare() // the unsent answer sent again
    h.control.graded = { kind: 'graded', score: 2, gap: '', codeRefs: [] }
    await h.steps.answer('CANARY-RUN failed uploads are retried safely.')

    expect(h.active()?.quiz).toBe(null)
    expect(h.grades.map(call => call.index)).toEqual([0, 1, 1, 2])
    expectNoEarlyKeyPoint(h)
  })
})

// /clear and /resume: the same process goes on under another session id, and that session has shown nothing yet.
describe('an answer first sent in another session of the same process', () => {
  // Question 2 shown here, then this process goes on as another session, with `onDisk` in active.json.
  const switched = async (onDisk: ActiveQuiz) => {
    const h = await shownHarness({ ...onDisk, current: 1 })
    h.writeElsewhere(onDisk)
    h.control.sessionId = OTHER
    return h
  }
  const CLEARED = { isPaused: true, pausedAt: PAUSED_AT }

  test('47. not graded, nothing logged: the text echoed, the question shown, a notice; the next answer is graded', async () => {
    const h = await switched(quizOf(CLEARED))
    await h.steps.answer(ANSWER)

    expect(h.grades).toEqual([])
    expect(h.rows[0]!.includes(ANSWER)).toBe(true)
    expect(h.rows.at(-1)!.includes(QUESTIONS[1]!.question)).toBe(true)
    expect(h.notices).toEqual([NOTICES.answerAgain])
    expect(h.active()?.quiz?.held).toBe(null)
    expect(await h.log()).toEqual([])
    await h.steps.answer(ANSWER)
    expect(h.grades.map(call => call.index)).toEqual([1])
    expect(h.active()?.quiz?.current).toBe(2)
    expectNoEarlyKeyPoint(h)
  })

  test('48. the quiz moved on since the earlier session showed it: the current question is shown, not refused as stale', async () => {
    const h = await switched(quizOf({ ...CLEARED, current: 2 }))
    await h.steps.answer(ANSWER)

    expect(h.grades).toEqual([])
    expect(h.rows.at(-1)!.includes(QUESTIONS[2]!.question)).toBe(true)
    expect(h.notices).toEqual([NOTICES.answerAgain])
    expect(await h.log()).toEqual([])
  })

  test('49. the next question a landing grade shows counts for the session that SENT the answer, not the one it lands in', async () => {
    const h = await shownHarness(quizOf())
    const { gate, open } = gateOf()
    h.control.gradeGate = gate
    const sent = h.steps.answer(ANSWER)
    await drain()
    expect(h.grades.map(call => call.index)).toEqual([1])
    // Meanwhile this process goes on as another session, and the quiz on disk is that session's, running.
    h.control.sessionId = OTHER
    h.writeElsewhere({ ...h.active()!.quiz!, sessionId: OTHER })
    open()
    await sent
    expect(h.active()?.quiz?.current).toBe(2)
    expect(h.rows.at(-1)!.includes(QUESTIONS[2]!.question)).toBe(true)

    h.notices.length = 0
    await h.steps.answer(ANSWER)
    expect(h.grades.map(call => call.index)).toEqual([1])
    expect(h.notices).toEqual([NOTICES.answerAgain])
    expect((await h.log()).length).toBe(1)
  })

  test('50. not too strict: paused in the SAME session, the answer is graded straight away', async () => {
    const h = await shownHarness(quizOf(CLEARED))
    await h.steps.answer(ANSWER)
    expect(h.grades.map(call => call.index)).toEqual([1])
    expect(h.notices).toEqual([])
    expect(h.active()?.quiz?.current).toBe(2)
  })

  test('51. /quiz send is as before: it grades the held draft without showing the question again', async () => {
    const h = await switched(quizOf({ ...CLEARED, held: DRAFT }))
    await h.steps.send()
    expect(h.grades.map(call => [call.index, call.answer])).toEqual([[1, DRAFT.text]])
    expect(h.rows.filter(row => row.includes(QUESTIONS[1]!.question)).every(row => KP(1).every(point => row.includes(point)))).toBe(true)
  })

  test('52. /quiz send is as before: a draft of a question the earlier session never showed is still refused', async () => {
    const h = await switched(quizOf({ ...CLEARED, current: 2, held: { kind: 'draft', text: 'CANARY-THEIRS for Q3 and' } }))
    await h.steps.send()
    expect(h.grades).toEqual([])
    expect(h.notices).toEqual([NOTICES.staleView])
  })
})
