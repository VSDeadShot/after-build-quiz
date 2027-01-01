import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { CommandRunResult, EngineInterface, On } from 'claude-code'

import type { LogEntry } from '../hooks/log.ts'
import { PAUSED_STATUS } from '../hooks/pause.ts'
import { saveQueue } from '../hooks/queue.ts'
import { register } from '../hooks/register.ts'
import { NOTICES } from '../hooks/steps.ts'
import { commit } from './fake-git.ts'
import { aborted, answered, apiError } from './fake-model.ts'
import { ACTIVE } from './quiz-fixture.ts'
import { DATA, OLD, pendingEntry, SESSION } from './world.ts'
import { ANSWERS, generated, GIVE_UP, graded, HEADLESS, INTERACTIVE, QUESTIONS, quizWorld, REJECTED, TOP } from './world-quiz.ts'
import type { Options, QuizWorld } from './world-quiz.ts'

// 3i4b: /quiz through the wiring, with the real steps, stores, log, context pack and rows over a fake model,
// git, file system and clock. What the steps decide is steps-start and steps-answer's; here it is what
// register.ts hands them. Numbered as in the approved list (2026-12-28); 16 to 18 came first.
// Every private string starts with CANARY.

const [A1, A2, A3] = ANSWERS
const LATE = 'CANARY-LATE the dropped call answered after all'
const MINUTE = 60_000
const CLEARED = { sessionId: SESSION, reason: 'clear', resume: { id: SESSION } } as const

// A quiz of this session at question 1, shown here by /quiz, and A1 typed: the grader's first call is waiting.
const grading = async ($: Engine, on: On, options: Options = {}): Promise<QuizWorld> => {
  const q = await quizWorld(on, { quiz: {}, ...options })
  await q.start($)
  await q.typed($, '')
  await q.typed($, A1)
  expect(q.calls.length).toBe(1) // red: nothing was sent to the grader
  expect(q.active()?.held).toEqual({ kind: 'unsent', text: A1 })
  return q
}

// No quiz yet, one pending commit, /quiz typed: the question call is waiting.
const preparing = async ($: Engine, on: On, options: Options = {}): Promise<QuizWorld> => {
  const q = await quizWorld(on, options)
  await q.start($)
  await q.typed($, '')
  expect(q.calls.length).toBe(1) // red: no questions were asked for
  return q
}

// Where a quiz stands when an answer was not graded: same question, the answer kept, nothing logged.
const expectKept = (q: QuizWorld, answer: string) => {
  const quiz = q.active()
  expect([quiz?.current, quiz?.held, quiz?.attempt]).toEqual([0, { kind: 'unsent', text: answer }, null])
  expect(q.logged()).toEqual([])
}

describe('16 a grading call that never settles does not leave /quiz stuck on "grading"', () => {
  test('up to 185 s it is still being graded: /quiz and /quiz send say so, and nothing more is sent', async ($, on) => {
    const q = await grading($, on)
    await q.clock.advance(GIVE_UP - 1)
    expect((await q.typed($, '')).notices).toEqual([NOTICES.grading])
    expect((await q.typed($, 'send')).notices).toEqual([NOTICES.grading])
    expect(q.calls.length).toBe(1)
    expect(q.giveUps()).toEqual(['waiting'])
  })

  test('at 185 s it is given up: one notice, the answer kept unsent, the same question, nothing logged', async ($, on) => {
    const q = await grading($, on)
    await q.clock.advance(GIVE_UP - 1)
    const before = q.logs.length
    await q.clock.advance(1)
    await q.settle()
    expect(q.shown(before)).toEqual([NOTICES.gradeUnavailable])
    expectKept(q, A1)
  })

  test('giving up sends nothing again by itself: still one call ten minutes later, and no other limit running', async ($, on) => {
    const q = await grading($, on)
    await q.clock.advance(GIVE_UP)
    await q.settle()
    expect(q.shown().filter(text => text === NOTICES.gradeUnavailable).length).toBe(1)
    await q.clock.advance(10 * MINUTE)
    await q.settle()
    expect(q.calls.length).toBe(1)
    expect(q.giveUps()).toEqual(['fired'])
    expectKept(q, A1)
  })

  test('then a bare /quiz sends the same answer again, once', async ($, on) => {
    const q = await grading($, on)
    await q.clock.advance(GIVE_UP)
    await q.settle()
    const again = await q.typed($, '')
    expect(again.notices).toEqual([])
    expect(q.calls.length).toBe(2)
    expect(q.call(2).request.prompt.includes(A1)).toBe(true)
    expect(q.giveUps()).toEqual(['fired', 'waiting'])
  })

  test('the limit is per call: a second try after a rejected reply has its own 185 s, and dropping it is no third try', async ($, on) => {
    const q = await grading($, on)
    await q.clock.advance(100_000)
    await q.reply(1, REJECTED)
    expect(q.calls.length).toBe(2)
    await q.clock.advance(GIVE_UP - 1)
    expect((await q.typed($, '')).notices).toEqual([NOTICES.grading])
    const before = q.logs.length
    await q.clock.advance(1)
    await q.settle()
    expect(q.shown(before)).toEqual([NOTICES.gradeUnavailable])
    await q.clock.advance(10 * MINUTE)
    await q.settle()
    expect(q.calls.length).toBe(2)
    expect(q.giveUps()).toEqual(['cancelled', 'fired'])
    expectKept(q, A1)
  })
})

describe('17 a late reply from a call that was given up changes nothing', () => {
  // Call 1 was given up and the answer sent again: call 2 is waiting.
  const resent = async ($: Engine, on: On) => {
    const q = await grading($, on)
    await q.clock.advance(GIVE_UP)
    await q.settle()
    await q.typed($, '')
    expect(q.calls.length).toBe(2) // the resend went out
    return q
  }

  for (const [name, settleLate] of [
    ['a full grade', (q: QuizWorld) => { q.call(1).answer(graded(0, A1, LATE)) }],
    ['a reply that fails the checks', (q: QuizWorld) => { q.call(1).answer(REJECTED) }],
    ['an error', (q: QuizWorld) => { q.call(1).fail(LATE) }],
  ] as [string, (q: QuizWorld) => void][]) {
    test(`${name}, while call 2 is grading: not call 2's grade, still busy, nothing logged, no advance; then call 2 lands once`, async ($, on) => {
      const q = await resent($, on)
      const logsBefore = q.logs.length
      const rowsBefore = q.placed.length
      settleLate(q)
      await q.settle()

      expect(q.shown(logsBefore)).toEqual([])
      expect(q.placed.length).toBe(rowsBefore)
      expectKept(q, A1)
      expect((await q.typed($, '')).notices).toEqual([NOTICES.grading])
      expect(q.calls.length).toBe(2)

      await q.reply(2, graded(1, A1, 'CANARY-SECOND the server is not named'))
      expect(q.logged().map(line => [line.score, line.answer, line.gap])).toEqual([
        [1, A1, 'CANARY-SECOND the server is not named (src/upload.ts:8)'],
      ])
      expect([q.active()?.current, q.active()?.held]).toEqual([1, null])
      expect((await q.rows($)).join('\n').includes('CANARY-LATE')).toBe(false)
      expect(q.calls.length).toBe(2)
      expect(q.giveUps()).toEqual(['fired', 'cancelled'])
    })
  }

  test('a full grade when nothing is being graded: nothing logged or shown, and the answer can still be sent again', async ($, on) => {
    const q = await grading($, on)
    await q.clock.advance(GIVE_UP)
    await q.settle()
    const rowsBefore = q.placed.length
    const logsBefore = q.logs.length
    await q.reply(1, graded(1, A1, LATE))
    expect([q.shown(logsBefore), q.placed.length]).toEqual([[], rowsBefore])
    expectKept(q, A1)
    await q.typed($, '')
    expect(q.calls.length).toBe(2)
  })
})

describe('18 a question call that never settles does not leave /quiz stuck on "preparing"', () => {
  test('up to 185 s /quiz says a quiz is being prepared, and starts no second one', async ($, on) => {
    const q = await preparing($, on)
    await q.clock.advance(GIVE_UP - 1)
    expect((await q.typed($, '')).notices).toEqual([NOTICES.preparing])
    expect(q.calls.length).toBe(1)
    expect(q.giveUps()).toEqual(['waiting'])
  })

  test('at 185 s it is given up: one notice, no quiz, the commit still pending, and no call by itself', async ($, on) => {
    const q = await preparing($, on)
    const before = q.logs.length
    await q.clock.advance(GIVE_UP)
    await q.settle()
    await q.clock.advance(10 * MINUTE)
    await q.settle()
    expect(q.shown(before)).toEqual([NOTICES.unavailable])
    expect(q.active() ?? null).toBe(null)
    expect(q.queue().pending.map(entry => entry.hash)).toEqual([q.hash])
    expect(q.queue().expired).toEqual([])
    expect(q.calls.length).toBe(1)
    expect(q.giveUps()).toEqual(['fired'])
  })

  test('then /quiz prepares again; the late reply of call 1 is not the quiz, call 2\'s is', async ($, on) => {
    const q = await preparing($, on)
    await q.clock.advance(GIVE_UP)
    await q.settle()
    await q.typed($, '')
    expect(q.calls.length).toBe(2)

    await q.reply(1, generated(QUESTIONS.map(one => ({ ...one, question: `${LATE}: ${one.qtype}?` }))))
    expect(q.active() ?? null).toBe(null)
    expect((await q.typed($, '')).notices).toEqual([NOTICES.preparing])

    await q.reply(2, generated())
    expect(q.active()?.questions.map(one => one.question)).toEqual(QUESTIONS.map(one => one.question))
    const rows = (await q.rows($)).join('\n')
    expect([rows.includes('CANARY-LATE'), rows.includes(QUESTIONS[0]!.question)]).toEqual([false, true])
    expect(q.calls.length).toBe(2)
  })
})

describe('the 185 s limit is cancelled when a call settles', () => {
  for (const [name, settleCall, logged] of [
    ['a grade', (q: QuizWorld) => { q.call(1).answer(graded(1, A1, 'CANARY-GAP')) }, 1],
    ['no output (aborted)', (q: QuizWorld) => { q.call(1).give(aborted()) }, 0],
    ['an error', (q: QuizWorld) => { q.call(1).fail('CANARY-ERROR') }, 0],
  ] as [string, (q: QuizWorld) => void, number][]) {
    test(`grading, ${name}: one limit, waiting while the call runs, cancelled after it, and silent later`, async ($, on) => {
      const q = await grading($, on)
      expect(q.giveUps()).toEqual(['waiting'])
      settleCall(q)
      await q.settle()
      expect(q.giveUps()).toEqual(['cancelled'])
      expect(q.logged().length).toBe(logged)
      const before = q.logs.length
      await q.clock.advance(GIVE_UP * 2)
      await q.settle()
      expect(q.shown(before)).toEqual([])
      expect(q.giveUps()).toEqual(['cancelled'])
    })
  }

  test('the questions: one limit, waiting while the call runs, cancelled once they are in', async ($, on) => {
    const q = await preparing($, on)
    expect(q.giveUps()).toEqual(['waiting'])
    await q.reply(1, generated())
    expect(q.giveUps()).toEqual(['cancelled'])
    expect(q.active()?.questions.length).toBe(3)
  })
})

describe('1 /quiz answers at once; the model works on after it', () => {
  test('starting a quiz: answered, with nothing in it, while the question call still runs', async ($, on) => {
    const q = await quizWorld(on)
    await q.start($)
    const done = await q.typed($, '')
    expect(q.calls.length).toBe(1)
    expect(done.answered).toEqual({})
  })

  test('an answer: answered while the grader still runs, and the next prompt goes in at once, unchanged', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    await q.start($)
    await q.typed($, '')
    const done = await q.typed($, A1)
    expect(q.calls.length).toBe(1)
    expect(done.answered).toEqual({})
    expect(await q.prompted($, 'fix the login bug')).toEqual({ text: 'fix the login bug' })
    expect(q.prompts.length).toBe(1)
    expect(q.logged()).toEqual([]) // the grade had not landed: nothing waited for it
  })
})

describe('2 a full quiz', () => {
  test('/quiz, three answers: three log lines with ids of their own, the commit off pending, no quiz left', async ($, on) => {
    const q = await quizWorld(on)
    await q.start($)
    await q.typed($, '')
    await q.reply(1, generated())
    for (const [index, answer] of ANSWERS.entries()) {
      expect(q.active()?.current).toBe(index)
      await q.typed($, answer)
      await q.reply(index + 2, graded(1, answer, `CANARY-GAP${index + 1} one point is missing`))
    }

    const lines = q.logged()
    expect(lines.map(line => [line.qtype, line.question, line.answer, line.score, line.commit])).toEqual(
      QUESTIONS.map((one, index) => [one.qtype, one.question, ANSWERS[index]!, 1, q.hash]))
    expect(new Set(lines.map(line => line.id)).size).toBe(3)
    expect(lines.every(line => line.id !== '')).toBe(true)
    expect(q.active()).toBe(null)
    expect(q.queue().pending).toEqual([])
    expect(q.shown()).toEqual([NOTICES.finished])
    expect(q.calls.length).toBe(4)
  })
})

describe('3 no leak: quiz content reaches the person in rows only', () => {
  test('start, draft, send, unsent, resend, pause, resume, ungraded, skip: CANARY in no log, status, answer or core run', async ($, on) => {
    const q = await quizWorld(on)
    const answers: unknown[] = []
    const type = async (args: string) => { answers.push((await q.typed($, args)).answered) }
    const draft = 'CANARY-DRAFT it sends the same id because'
    await q.start($)
    await type('')
    await q.reply(1, generated())
    await type(draft)
    expect(q.active()?.held).toEqual({ kind: 'draft', text: draft })
    await type('send')
    q.call(2).give(apiError())
    await q.settle()
    expect(q.active()?.held).toEqual({ kind: 'unsent', text: draft })
    await type('')
    await q.reply(3, graded(1, draft, 'CANARY-GAP the server is not named'))
    expect(q.active()?.current).toBe(1)
    await q.prompted($, 'fix the login bug')
    expect(q.active()?.isPaused).toBe(true)
    await type('')
    expect(q.active()?.isPaused).toBe(false)
    await type(A2)
    await q.reply(4, REJECTED)
    await q.reply(5, REJECTED)
    expect(q.logged().map(line => line.score)).toEqual([1, null])
    await type('skip')
    expect(q.active()).toBe(null)

    expect(answers).toEqual(Array.from({ length: 7 }, () => ({})))
    expect(q.coreRuns).toEqual([])
    expect(q.session.appended()).toEqual([]) // no row in the conversation, whatever its role
    const outside = JSON.stringify({ logs: q.logs, statuses: q.statuses, answers, prompts: q.prompts, ids: q.placed })
    expect(outside.includes('CANARY')).toBe(false)
    // the rows did carry it, so the check above looked for the right thing
    const rows = (await q.rows($)).join('\n')
    for (const text of ['CANARY-Q1', draft, 'CANARY-GAP', 'CANARY-KP1', 'CANARY-Q2', A2]) {
      expect([text, rows.includes(text)]).toEqual([text, true])
    }
  })
})

describe('4 the model requests', () => {
  test('the model setting, text blocks only, no tools and no conversation; grading reads the same pack', { options: { model: 'claude-sonnet-5-5' } }, async ($, on) => {
    const q = await preparing($, on)
    await q.reply(1, generated())
    await q.typed($, A1)
    expect(q.calls.length).toBe(2)
    for (const { request } of q.calls) {
      expect([request.model, request.effort, request.maxTokens, request.timeoutMs]).toEqual(['claude-sonnet-5-5', 'high', 16000, 180000])
      expect([request.tools, request.from, request.promptMessages]).toEqual([undefined, undefined, undefined])
    }
    const [questions, grade] = q.calls.map(one => one.request.promptBlocks ?? [])
    expect([questions!.length, grade!.length]).toEqual([2, 3])
    expect(questions![0]!.text.includes('src/upload.ts')).toBe(true) // the pack of the real commit
    expect(grade![0]).toEqual(questions![0]!)
    expect(grade![2]!.text.includes(A1)).toBe(true)
  })
})

describe('5 headless (claude -p), with a quiz on disk and a commit pending', () => {
  for (const [name, args, notice] of [
    ['bare', '', NOTICES.noSurface], ['send', 'send', NOTICES.noSurface], ['skip', 'skip', NOTICES.noSurface],
    ['an answer', A1, NOTICES.noSurfaceAnswer],
  ] as [string, string, string][]) {
    test(`${name}: the notice only; no model call, no write, no row`, async ($, on) => {
      const q = await quizWorld(on, { quiz: { held: { kind: 'unsent', text: A1 } } })
      await q.start($, HEADLESS)
      const writes = q.fs.writes.length
      expect((await q.typed($, args)).notices).toEqual([notice])
      expect([q.calls.length, q.fs.writes.length - writes, q.placed.length]).toEqual([0, 0, 0])
    })
  }
})

describe('6 a prompt sent while the quiz is being prepared', () => {
  test('the quiz is saved paused, no question is shown, and /quiz then shows it', async ($, on) => {
    const q = await preparing($, on)
    expect(await q.prompted($, 'fix the login bug')).toEqual({ text: 'fix the login bug' })
    await q.reply(1, generated())
    expect(q.active()?.isPaused).toBe(true)
    expect(q.shown()).toEqual([NOTICES.readyPaused])
    expect((await q.rows($)).join('\n').includes('CANARY-Q1')).toBe(false)
    expect(q.statuses.at(-1)).toBe(PAUSED_STATUS)

    await q.typed($, '')
    expect(q.active()?.isPaused).toBe(false)
    expect((await q.rows($)).join('\n').includes('CANARY-Q1')).toBe(true)
  })
})

describe('6b the session ends while the quiz is being prepared', () => {
  test('the quiz is saved paused and not shown', async ($, on) => {
    const q = await preparing($, on)
    await $.session.end(CLEARED)
    await q.reply(1, generated())
    expect(q.active()?.isPaused).toBe(true)
    expect((await q.rows($)).join('\n').includes('CANARY-Q1')).toBe(false)
  })
})

describe('7 how this session sees the quiz follows /quiz', () => {
  const started = async ($: Engine, on: On) => {
    const q = await preparing($, on)
    await q.reply(1, generated())
    expect(q.active()?.isPaused).toBe(false)
    return q
  }

  test('a quiz started by /quiz is running: the next prompt pauses it', async ($, on) => {
    const q = await started($, on)
    await q.prompted($, 'fix the login bug')
    expect(q.active()?.isPaused).toBe(true)
  })

  test('after /clear (another session id, active.json unreadable as it starts) a prompt writes nothing', async ($, on) => {
    const q = await started($, on)
    q.enterSession('session-two')
    q.fs.makeUnreadable(ACTIVE)
    await q.start($)
    q.fs.makeReadable(ACTIVE)
    const writes = q.fs.writes.length
    await q.prompted($, 'fix the login bug')
    expect(q.fs.writes.length).toBe(writes)
    expect(q.active()?.isPaused).toBe(false)
  })

  test('an answer alone never pauses the running quiz, not even for a moment; a normal prompt afterwards still does', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    await q.start($)
    await q.typed($, '')
    const saved: boolean[] = [] // isPaused, in every active.json written from here on
    const write = q.fs.io.write
    q.fs.io.write = (path, text) => {
      if (path === ACTIVE) saved.push((JSON.parse(text) as { quiz: { isPaused: boolean } }).quiz.isPaused)
      return write(path, text)
    }
    await q.typed($, A1)
    expect(q.active()?.isPaused).toBe(false) // while it is being graded
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect([q.active()?.current, q.active()?.isPaused]).toEqual([1, false])
    expect(saved.length > 0).toBe(true)
    expect(saved.includes(true)).toBe(false)

    expect(await q.prompted($, 'fix the login bug')).toEqual({ text: 'fix the login bug' })
    expect(q.active()?.isPaused).toBe(true)
  })

  // As the engine types describe /clear: session.end, then another id, and no session.start.
  test('a grade that lands after a real /clear: logged and shown, the quiz paused, no next question', async ($, on) => {
    const q = await grading($, on)
    await $.session.end(CLEARED)
    q.enterSession('session-two')
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect(q.logged().length).toBe(1)
    expect([q.active()?.current, q.active()?.sessionId, q.active()?.isPaused]).toEqual([1, SESSION, true])
    const rows = (await q.rows($)).join('\n')
    expect([rows.includes('CANARY-GAP'), rows.includes('CANARY-Q2')]).toEqual([true, false])
    expect(q.statuses.at(-1)).toBe(PAUSED_STATUS)
  })

  test('a grade that lands after a session.start under another id: logged and shown, but the quiz is the other session\'s: paused, no next question', async ($, on) => {
    const q = await grading($, on)
    q.enterSession('session-two')
    await q.start($)
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect(q.logged().length).toBe(1)
    expect([q.active()?.current, q.active()?.sessionId]).toEqual([1, SESSION])
    const rows = (await q.rows($)).join('\n')
    expect([rows.includes('CANARY-GAP'), rows.includes('CANARY-Q2')]).toEqual([true, false])
    expect(q.statuses.at(-1)).toBe(PAUSED_STATUS)
  })

  // The first answer of a session that has shown nothing: echoed, not graded, not logged; question `n` shown.
  const expectShownInstead = async ($: Engine, q: QuizWorld, answer: string, n: number) => {
    const calls = q.calls.length
    const attempts = q.logged().length
    const first = await q.typed($, answer)
    expect(q.calls.length).toBe(calls) // red: it went to the grader
    expect(first.notices).toEqual([NOTICES.answerAgain])
    const rows = (await q.rows($)).slice(-first.rowIds.length)
    expect([rows[0]!.includes(answer), rows.at(-1)!.includes(`CANARY-Q${n}`)]).toEqual([true, true])
    expect([q.logged().length, q.active()?.held]).toEqual([attempts, null])
    await q.typed($, answer)
    expect(q.calls.length).toBe(calls + 1)
  }

  test('after a real /clear the first answer is not graded: the question is shown again, and the next answer is graded', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    await q.start($)
    await q.typed($, '')
    await $.session.end(CLEARED)
    q.enterSession('session-two')
    expect(q.active()?.isPaused).toBe(true)
    await expectShownInstead($, q, A1, 1)
  })

  test('the same after /resume, which starts the other session with a session.start', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    await q.start($)
    await q.typed($, '')
    await $.session.end({ ...CLEARED, reason: 'resume' })
    q.enterSession('session-two')
    await q.start($)
    await expectShownInstead($, q, A1, 1)
  })

  test('/clear while an answer is graded: the next answer meets question 2, shown, not a refusal', async ($, on) => {
    const q = await grading($, on)
    await $.session.end(CLEARED)
    q.enterSession('session-two')
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect(q.active()?.current).toBe(1)
    await expectShownInstead($, q, A2, 2)
  })

  test('/clear whose pause could not be saved, while an answer is graded: question 2 counts for the session before it', async ($, on) => {
    const q = await grading($, on)
    const write = q.fs.io.write
    q.fs.io.write = async (path, text) => {
      if (path.startsWith(ACTIVE)) throw new Error('EACCES')
      await write(path, text)
    }
    await $.session.end(CLEARED)
    q.fs.io.write = write
    q.enterSession('session-two')
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect([q.active()?.current, q.active()?.isPaused]).toEqual([1, false])
    await expectShownInstead($, q, A2, 2)
  })

  test('not too strict: a normal prompt pauses the quiz, and the next answer in the same session is graded straight away', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    await q.start($)
    await q.typed($, '')
    await q.prompted($, 'fix the login bug')
    expect(q.active()?.isPaused).toBe(true)
    const answered = await q.typed($, A1)
    expect([q.calls.length, answered.notices]).toEqual([1, []])
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect([q.logged().length, q.active()?.current, q.active()?.isPaused]).toEqual([1, 1, false])
  })

  // Live, 2.1.358: /compact goes on in the same transcript file, under the same session id.
  test('not too strict: after /compact (the same session id) the next answer is graded straight away', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    const summary = [{ role: 'user' as const, text: 'a summary', toolUses: [] }]
    on('session.compact', () => ({ messages: summary }))
    await q.start($)
    await q.typed($, '')
    await $.session.compact({ trigger: 'manual', messages: summary })
    await q.settle()
    const answered = await q.typed($, A1)
    expect([q.calls.length, answered.notices]).toEqual([1, []])
  })

  test('/quiz records the session id with the view: unknown at start, then shown, it survives a failed read in the same session', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    q.breakSessionId()
    await q.start($)
    q.restoreSessionId()
    expect((await q.typed($, '')).rowIds.length).toBe(1)
    q.fs.makeUnreadable(ACTIVE)
    await q.start($)
    q.fs.makeReadable(ACTIVE)
    await q.prompted($, 'fix the login bug')
    expect(q.active()?.isPaused).toBe(true)
  })
})

describe('8 the status line follows /quiz', () => {
  const OTHER = pendingEntry('d'.repeat(40))
  const PAUSED = { isPaused: true, pausedAt: OLD }

  test('resuming a paused quiz: the paused note goes, the pending count stays', async ($, on) => {
    const q = await quizWorld(on, { quiz: PAUSED })
    await q.start($)
    expect(q.statuses.at(-1)).toBe(PAUSED_STATUS)
    await q.typed($, '')
    expect(q.statuses.at(-1)).toBe('1 quiz pending')
  })

  test('skipping a paused quiz: its commit still counts as pending', async ($, on) => {
    const q = await quizWorld(on, { quiz: PAUSED, others: [OTHER] })
    await q.start($)
    expect(q.statuses.at(-1)).toBe(`${PAUSED_STATUS} · 2 pending`)
    await q.typed($, 'skip')
    expect(q.statuses.at(-1)).toBe('2 quizzes pending')
  })

  for (const [name, others, status] of [
    ['with another commit pending: one fewer', [OTHER], '1 quiz pending'],
    ['with nothing else pending: cleared', [], undefined],
  ] as [string, Options['others'], string | undefined][]) {
    test(`finishing, ${name}`, async ($, on) => {
      const q = await quizWorld(on, { quiz: { current: 2 }, others })
      await q.start($)
      await q.typed($, '')
      await q.typed($, A3)
      await q.reply(1, graded(1, A3, 'CANARY-GAP'))
      expect(q.active()).toBe(null)
      expect(q.statuses.at(-1)).toBe(status)
    })
  }

  // The queue changes at /quiz and no quiz comes of it, or not yet: the count follows all the same.
  const reasons = (q: QuizWorld) => q.queue().expired.map(entry => entry.reason)

  test('the only commit is missing: it expires at /quiz, and the count is cleared', async ($, on) => {
    const q = await quizWorld(on)
    await q.start($)
    expect(q.statuses.at(-1)).toBe('1 quiz pending')
    q.repo.commits.delete(q.hash)
    expect((await q.typed($, '')).notices).toEqual([NOTICES.nothingPending])
    expect([q.queue().pending, reasons(q)]).toEqual([[], ['missing']])
    expect(q.statuses.at(-1)).toBe(undefined)
  })

  test('the newest of two is missing: one fewer already while the other one\'s questions are being written', async ($, on) => {
    const q = await quizWorld(on, { others: [{ ...OTHER, committedAt: '2026-09-02T10:00:00Z' }] }) // not in the repo
    await q.start($)
    expect(q.statuses.at(-1)).toBe('2 quizzes pending')
    expect((await q.typed($, '')).notices).toEqual([])
    expect([q.calls.length, q.giveUps()]).toEqual([1, ['waiting']])
    expect([q.queue().pending.map(entry => entry.hash), reasons(q)]).toEqual([[q.hash], ['missing']])
    expect(q.statuses.at(-1)).toBe('1 quiz pending')
  })

  test('two replies not grounded in the diff: the commit expires, and the count is cleared', async ($, on) => {
    const q = await preparing($, on)
    expect(q.statuses.at(-1)).toBe('1 quiz pending')
    const before = q.logs.length
    const ungrounded = generated(QUESTIONS.map(one => ({ ...one, codeRefs: ['src/nowhere.ts:1'] })))
    await q.reply(1, ungrounded)
    await q.reply(2, ungrounded)
    expect(q.shown(before)).toEqual([NOTICES.ungrounded])
    expect([q.queue().pending, reasons(q)]).toEqual([[], ['ungrounded']])
    expect(q.statuses.at(-1)).toBe(undefined)
  })

  test('finishing, but active.json cannot be cleared: the commit is off pending, and the count is cleared', async ($, on) => {
    const q = await quizWorld(on, { quiz: { current: 2 } })
    await q.start($)
    await q.typed($, '')
    await q.typed($, A3)
    expect(q.statuses.at(-1)).toBe('1 quiz pending')
    const write = q.fs.io.write
    q.fs.io.write = async (path, text) => {
      if (path.startsWith(ACTIVE) && (JSON.parse(text) as { quiz: unknown }).quiz === null) throw new Error('EACCES')
      await write(path, text)
    }
    const before = q.logs.length
    await q.reply(1, graded(1, A3, 'CANARY-GAP'))
    expect(q.shown(before)).toEqual([NOTICES.saveFailed])
    expect([q.active()?.current, q.queue().pending]).toEqual([2, []])
    expect(q.statuses.at(-1)).toBe(undefined)
  })

  test('another session took the last commit off pending: /quiz finds none, and the count is cleared', async ($, on) => {
    const q = await quizWorld(on)
    await q.start($)
    expect(q.statuses.at(-1)).toBe('1 quiz pending')
    await saveQueue(q.fs.io, DATA, { ...q.queue(), pending: [] })
    expect((await q.typed($, '')).notices).toEqual([NOTICES.nothingPending])
    expect(q.statuses.at(-1)).toBe(undefined)
  })
})

describe('8b the status line cannot be drawn', () => {
  // Without the engine: register's own hooks over a hand-made `$`, on the files and the git of quizWorld. The engine
  // drops an error from $.ui.status before this plugin sees it, so in the other tests no redraw can fail.
  // A rejection nobody handles fails the run by itself ("the file ran to its end").
  test('/quiz still makes its quiz and shows question 1, with no notice and no unhandled rejection', async (_$, on) => {
    const q = await quizWorld(on)
    type Hook = ($: EngineInterface, e: unknown, next: (e: unknown) => Promise<unknown>) => Promise<unknown>
    const hooks: { event: string; hook: Hook }[] = []
    register(((event: string, ...rest: unknown[]) => {
      hooks.push({ event, hook: rest.at(-1) as Hook })
      return { catch: () => undefined }
    }) as unknown as On, {})
    const hookOf = (event: string) => hooks.find(one => one.event === event)!.hook

    const timers: (() => void)[] = []
    const logs: string[] = []
    const placed: string[] = []
    let isBroken = false
    let failed = 0
    const fake = {
      env: { get: async (name: string) => (name === 'USERPROFILE' ? DATA.slice(0, DATA.lastIndexOf('/')) : undefined) },
      clock: {
        now: async () => Date.parse(OLD),
        after: (ms: number, run: () => void) => {
          if (ms === 0) timers.push(run)
          return { cancel: () => undefined }
        },
      },
      fs: { ...q.fs.io, exists: async (path: string) => path === 'C:/' || path === TOP || q.fs.io.exists(path), list: async () => [] },
      process: { run: q.git.run },
      session: { id: async () => SESSION, cwd: async () => INTERACTIVE.cwd },
      command: { register: async () => ({ command: 'quiz' }) },
      model: { complete: async () => answered(generated()) },
      ui: {
        log: (text: string) => { logs.push(text) },
        place: async ({ id }: { id: string }) => { placed.push(id); return { isPlaced: true } },
        status: () => {
          if (!isBroken) return
          failed++
          throw new Error('STATUS-DOWN')
        },
      },
    } as unknown as EngineInterface
    const settle = async () => {
      for (let round = 0; round < 20; round++) {
        for (const run of timers.splice(0)) run()
        for (let i = 0; i < 200; i++) await Promise.resolve()
      }
    }

    await hookOf('session.start')(fake, INTERACTIVE, async e => e)
    await settle()
    isBroken = true
    const ran = await hookOf('command.run')(fake, { command: 'quiz', args: '' }, async () => ({})) as CommandRunResult
    await settle()

    expect(failed > 0).toBe(true) // a redraw was tried, and failed
    expect([ran, logs]).toEqual([{}, []])
    expect([q.active()?.commit.hash, q.active()?.current, q.active()?.isPaused]).toEqual([q.hash, 0, false])
    expect(placed.length).toBe(2) // "preparing", then question 1
  })
})

describe('9 a data folder inside a repo', () => {
  for (const [name, args] of [['bare', ''], ['an answer', A1], ['send', 'send'], ['skip', 'skip']] as [string, string][]) {
    test(`${name}: says so every time; no model call, no write, no row`, { options: { dataDir: `${TOP}/.quiz` } }, async ($, on) => {
      const q = await quizWorld(on)
      await q.start($)
      const writes = q.fs.writes.length
      for (let time = 0; time < 2; time++) {
        const { notices } = await q.typed($, args)
        expect(notices.map(text => text.includes('is inside a git repo'))).toEqual([true])
        expect(notices.join().includes('CANARY')).toBe(false)
      }
      expect([q.calls.length, q.fs.writes.length - writes, q.placed.length]).toEqual([0, 0, 0])
    })
  }
})

describe('9b /quiz cannot run', () => {
  test('the session id cannot be read: the fixed notice and a fixed debug line, nothing of the error', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    await q.start($)
    q.breakSessionId()
    const before = q.logs.length
    await q.typed($, A1)
    expect(q.logs.slice(before).map(log => [log.to === 'debug', log.text])).toEqual([
      [false, NOTICES.failed], [true, 'after-build-quiz: /quiz failed'],
    ])
    expect([q.calls.length, q.placed.length]).toEqual([0, 0])
  })

  test('the data folder cannot be checked: the fixed notice, no step runs, and /quiz works once it can', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    const heal = q.git.run
    q.git.run = async () => { throw new Error('spawn git ENOENT') }
    await q.start($)
    const writes = q.fs.writes.length
    expect((await q.typed($, A1)).notices).toEqual([NOTICES.failed])
    expect([q.calls.length, q.placed.length, q.fs.writes.length - writes]).toEqual([0, 0, 0])
    q.git.run = heal
    expect((await q.typed($, '')).rowIds.length).toBe(1)
  })

  test('the model call fails: one fixed notice and no other line, the debug log included', async ($, on) => {
    const q = await grading($, on)
    const before = q.logs.length
    q.call(1).fail('CANARY-ERROR')
    await q.settle()
    expect(q.logs.slice(before).map(log => [log.to === 'debug', log.text])).toEqual([[false, NOTICES.gradeUnavailable]])
  })
})

describe('10 grading stays off the line', () => {
  test('a commit made while an answer is being graded is queued before the grade lands', async ($, on) => {
    const made: string[] = []
    const q = await grading($, on, {
      onTool: repo => { made.push(commit(repo, { subject: 'Add a', committedAt: '2026-10-10T08:30:05Z' }).hash) },
    })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add a"' })
    await q.settle()
    expect(made.length).toBe(1)
    expect(q.queue().pending.map(entry => entry.hash)).toEqual([q.hash, made[0]!])
    expect(q.logged()).toEqual([])
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect(q.logged().length).toBe(1)
  })
})

describe('11 a resend after a crash, in the month after the attempt', () => {
  const ATTEMPT = { id: 'attempt-before-the-crash', date: '2026-10-31T23:59:00.000Z' }
  const crashed: Options = { quiz: { held: { kind: 'unsent', text: A1 }, attempt: ATTEMPT }, startAt: '2026-11-01T08:00:00Z' }

  test('already logged: the logged grade is shown and the quiz moves on, with no model call and no second line', async ($, on) => {
    const q = await quizWorld(on, crashed)
    const line: LogEntry = {
      v: 1, ...ATTEMPT, repo: TOP, repoName: 'foo', commit: q.hash, subject: 'Retry uploads', qtype: 'why',
      concept: 'idempotency-retries', question: QUESTIONS[0]!.question, answer: A1, score: 1,
      gap: 'CANARY-LOGGED see src/upload.ts:8', codeRefs: ['src/upload.ts:8'],
    }
    q.fs.store.set(`${DATA}/log/2026-10.jsonl`, `${JSON.stringify(line)}\n`)
    await q.start($)
    await q.typed($, '')
    expect(q.active()?.current).toBe(1)
    const rows = (await q.rows($)).join('\n')
    expect([rows.includes('CANARY-LOGGED'), rows.includes('Score: 1/2')]).toEqual([true, true])
    expect(q.calls.length).toBe(0)
    expect(q.logged().map(one => [one.file, one.id])).toEqual([['2026-10.jsonl', ATTEMPT.id]])
  })

  test('not logged: graded again and logged once under the saved id and date, in the month it was sent', async ($, on) => {
    const q = await quizWorld(on, crashed)
    await q.start($)
    await q.typed($, '')
    expect(q.calls.length).toBe(1)
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect(q.logged().map(one => [one.file, one.id, one.date])).toEqual([['2026-10.jsonl', ATTEMPT.id, ATTEMPT.date]])
  })
})

describe('12 placed rows', () => {
  test('each row placed is drawn with its own lines', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    await q.start($)
    await q.typed($, '')
    await q.typed($, 'CANARY-L1 first line\nCANARY-L2 second line.')
    const rows = await q.rows($)
    expect(rows.length).toBe(2)
    expect(rows[0]!.split('\n')[1]).toBe(`Question 1 of 3 (WHY): ${QUESTIONS[0]!.question}`)
    expect(rows[1]).toBe('Your answer:\nCANARY-L1 first line\nCANARY-L2 second line.')
  })

  test('ids: one for each row, named after this load (the clock then), so no later load can repeat one', async ($, on) => {
    const loadedAt = '2026-10-12T07:08:09.123Z'
    const q = await quizWorld(on, { quiz: {}, startAt: loadedAt })
    await q.start($)
    await q.typed($, '')
    await q.clock.advance(MINUTE)
    await q.typed($, '')
    expect(q.placed.length).toBe(2)
    expect(new Set(q.placed).size).toBe(2)
    const names = [String(Date.parse(loadedAt)), loadedAt.replace(/[^A-Za-z0-9_-]/g, '_')]
    expect(q.placed.map(id => names.some(name => id.includes(name)))).toEqual([true, true])
  })
})

describe('13 the "not wired yet" notice is gone', () => {
  test('from the notices', () => {
    // the other reserved ones stay, so this is not the state before 3i4a
    expect(Object.keys(NOTICES).filter(key => ['notWired', 'statsLater', 'calibrateLater'].includes(key)).sort())
      .toEqual(['calibrateLater', 'statsLater'])
  })

  for (const [name, args] of [
    ['bare', ''], ['send', 'send'], ['skip', 'skip'], ['SKIP in capitals', 'SKIP'], ['an answer', A1],
    ['calibrate with devMode off (an answer)', 'calibrate'],
  ] as [string, string][]) {
    test(`from ${name}: something else is said or shown`, async ($, on) => {
      const q = await quizWorld(on, { quiz: {} })
      await q.start($)
      const done = await q.typed($, args)
      expect(done.notices.filter(text => /not wired/.test(text))).toEqual([])
      expect(done.notices.length + done.rowIds.length > 0).toBe(true)
    })
  }
})

describe('14 the context pack cannot be built when an answer is graded', () => {
  test('no model call; the answer is kept unsent, the same question, nothing logged', async ($, on) => {
    const gone = { repo: TOP, repoName: 'foo', hash: 'f'.repeat(40), subject: 'Gone' } // git show fails on it
    const q = await quizWorld(on, { quiz: { commit: gone } })
    await q.start($)
    await q.typed($, '')
    expect((await q.typed($, A1)).notices).toEqual([NOTICES.gradeUnavailable])
    expect(q.calls.length).toBe(0)
    expectKept(q, A1)
  })
})

describe('15 a slow grade still lands', () => {
  for (const wait of [MINUTE, GIVE_UP - 1]) {
    test(`after ${wait / 1000} s: logged once, dated when the answer was sent, its limit cancelled, the next question shown`, async ($, on) => {
      const q = await grading($, on)
      const sentAt = new Date(q.clock.now()).toISOString()
      await q.clock.advance(wait)
      await q.reply(1, graded(1, A1, 'CANARY-SLOW the server is not named'))
      expect(q.logged().map(line => [line.score, line.date])).toEqual([[1, sentAt]])
      expect([q.active()?.current, q.active()?.held, q.active()?.sessionId]).toEqual([1, null, SESSION])
      const rows = (await q.rows($)).join('\n')
      expect([rows.includes('CANARY-SLOW'), rows.includes('CANARY-Q2')]).toEqual([true, true])
      expect(q.giveUps()).toEqual(['cancelled'])
      expect(q.shown()).toEqual([])
    })
  }

  test('sent a minute after the question was shown: dated when it was sent, not at the first /quiz', async ($, on) => {
    const q = await quizWorld(on, { quiz: {} })
    await q.start($)
    await q.typed($, '')
    await q.clock.advance(MINUTE)
    const sentAt = new Date(q.clock.now()).toISOString()
    await q.typed($, A1)
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect(q.logged().map(line => line.date)).toEqual([sentAt])
  })

  test('/quiz typed while it is being graded does not move its date', async ($, on) => {
    const q = await grading($, on)
    const sentAt = new Date(q.clock.now()).toISOString()
    await q.clock.advance(MINUTE)
    expect((await q.typed($, '')).notices).toEqual([NOTICES.grading])
    await q.reply(1, graded(1, A1, 'CANARY-GAP'))
    expect(q.logged().map(line => line.date)).toEqual([sentAt])
  })
})
