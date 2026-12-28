import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { CommandRunInput, CommandRunResult, EngineInterface, ModelCompleteResult, On, PromptOrigin, PromptSubmitInput } from 'claude-code'

import * as registerModule from '../hooks/register.ts'
import { drawRow } from '../hooks/rows.tsx'
import { NOTICES } from '../hooks/steps.ts'
import { ACTIVE, fileText, quizOf } from './quiz-fixture.ts'
import { SESSION, world } from './world.ts'

// 3i4a: /quiz is registered, its arguments masked (register-mask.test.ts), and every form answered with a
// fixed notice: nothing is routed to the quiz steps yet (3i4b). No form makes a model call or writes a file,
// and no notice, status or answer carries what was typed. Every private string here starts with CANARY.

type World = ReturnType<typeof world>

const ME = 'after-build-quiz'
const INTERACTIVE = { cwd: 'C:\\work\\foo', surface: 'terminal', isInteractive: true } as const
const HEADLESS = { cwd: 'C:\\work\\foo', surface: null, isInteractive: false } as const

// The fixed texts 3i4a adds (pinned here; read through a record so this file loads before they exist).
const notices = NOTICES as unknown as Record<string, string | undefined>
const NOT_WIRED = 'after-build-quiz: /quiz is not wired yet'
const STATS_LATER = 'after-build-quiz: /quiz stats is not available yet'
const CALIBRATE_LATER = 'after-build-quiz: /quiz calibrate is not available yet'

const ANSWER_ONE = 'CANARY-ONE the delay doubles so the server can recover.'
const ANSWER_THREE = 'CANARY-L1 first line\nCANARY-L2 second\nCANARY-L3 third'
const QUIZ_FORMS: [string, string][] = [
  ['bare', ''],
  ['send', 'send'],
  ['skip', 'skip'],
  ['SKIP in capitals', 'SKIP'],
  ['a one-line answer', ANSWER_ONE],
  ['a three-line answer', ANSWER_THREE],
]
const ANSWERS = new Set([ANSWER_ONE, ANSWER_THREE])

const prompt = (text: string, origin: PromptOrigin = { kind: 'composer' }, extra: Partial<PromptSubmitInput> = {}): PromptSubmitInput =>
  ({ text, wait: false, origin, ...extra })

// The model beneath: counted, never expected to be called in 3i4a.
const countModel = (on: On) => {
  let calls = 0
  on('model.complete', () => {
    calls++
    return { value: { isAnswered: false, reason: 'empty-reply' } as unknown as ModelCompleteResult }
  })
  return () => calls
}

const started = async ($: Engine, w: World, start: typeof INTERACTIVE | typeof HEADLESS = INTERACTIVE) => {
  await $.session.start(start)
  await w.settle()
}

// What one /quiz did once the session had started: its answer, the notices, and what it touched.
const quiz = async ($: Engine, w: World, models: () => number, args: string) => {
  const logsBefore = w.logs.length
  const statusesBefore = w.statuses.length
  const writesBefore = w.fs.writes.length
  const orderBefore = w.order.length
  const modelsBefore = models()
  const answered: CommandRunResult = await $.command.run({
    command: 'quiz', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
  })
  await w.settle()
  const logs = w.logs.slice(logsBefore)
  return {
    answered,
    shown: logs.filter(log => log.to !== 'debug').map(log => log.text),
    logs,
    statuses: w.statuses.slice(statusesBefore),
    writes: w.fs.writes.length - writesBefore,
    git: w.order.slice(orderBefore).filter(step => step === 'git').length,
    models: models() - modelsBefore,
  }
}

describe('a1 /quiz is registered at session start', () => {
  test('once, named quiz, with an argument hint; not run mid-turn (no immediate)', async ($, on) => {
    const w = world(on, [])
    const result = await $.session.start(INTERACTIVE)
    await w.settle()
    expect(result).toEqual({ cwd: INTERACTIVE.cwd })
    expect(w.commands.map(spec => spec.name)).toEqual(['quiz'])
    const spec = w.commands[0]!
    expect(typeof spec.description).toBe('string')
    expect((spec.argumentHint ?? '').length > 0).toBe(true)
    expect(spec.immediate).toBeUndefined()
  })
})

describe('a3k the /quiz failure path still masks: the registered .catch is maskQuizOnError', () => {
  // The engine's part is imitated here, because nothing can make the loaded plugin's answering hook throw. As
  // probed on 2.1.358: a hook beneath in the same plugin throws, the mask's next rejects, and the first /quiz
  // hook's .catch gets the event as typed, with next.called false. What it hands to next is what runs beneath.
  // A .catch that fails before it calls next is dropped, and the typed text goes down: hence "at once" below.
  type Next = (e: CommandRunInput) => Promise<CommandRunResult>
  type QuizHook = ($: EngineInterface, e: CommandRunInput, next: Next) => unknown
  type Registered = { hook: QuizHook; onError?: QuizHook }

  const TYPED: CommandRunInput = {
    command: 'quiz', args: ANSWER_THREE, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
  }
  const MASKED = { ...TYPED, args: '' }
  // Read through the module namespace so this file loads before the export exists.
  const exported = registerModule as unknown as { maskQuizOnError?: unknown }

  // Any use of this $ throws, as a $ call that fails would.
  const poisoned = new Proxy({}, {
    get: (_target, noun) => { throw new Error(`$.${String(noun)} used on the failure path`) },
  }) as EngineInterface

  // The /quiz hooks the shipped register() registers, outermost first, each with the .catch put on it.
  const quizHooks = (): Registered[] => {
    const found: Registered[] = []
    const record = (event: string, matcher: unknown, hook?: unknown) => {
      const entry: Registered = { hook: (hook ?? matcher) as QuizHook }
      if (event === 'command.run' && (matcher as { command?: unknown }).command === 'quiz') found.push(entry)
      return { catch: (handler: unknown) => { entry.onError = handler as QuizHook } }
    }
    registerModule.register(record as unknown as On, {})
    return found
  }
  const firstHook = (): Registered => {
    const first = quizHooks()[0]
    expect(first !== undefined).toBe(true) // red: /quiz has no hook yet
    return first!
  }
  const onErrorOfFirst = (): QuizHook => {
    const { onError } = firstHook()
    expect(typeof onError).toBe('function')
    return onError!
  }

  const failedNext = () => {
    const seen: CommandRunInput[] = []
    const next = Object.assign(async (e: CommandRunInput): Promise<CommandRunResult> => { seen.push(e); return {} }, {
      called: false, error: { kind: 'throw', message: 'Error: inner failed', budget: 15_000 },
    })
    return { seen, next }
  }

  test('the mask is the first /quiz hook registered: it hands blank args down and fails when what is beneath fails', async () => {
    const { hook } = firstHook()
    const seen: CommandRunInput[] = []
    let failure = 'none'
    try {
      await hook(poisoned, TYPED, async e => { seen.push(e); throw new Error('inner failed') })
    } catch (error) {
      failure = String(error)
    }
    expect(seen).toEqual([MASKED])
    expect(failure).toBe('Error: inner failed')
  })

  test('the .catch recorded for the first /quiz hook is the exported maskQuizOnError itself', () => {
    const onError = onErrorOfFirst()
    expect(typeof exported.maskQuizOnError).toBe('function')
    expect(onError === exported.maskQuizOnError).toBe(true)
  })

  test('after a failure beneath, next gets the arguments blank and everything else as it came', async () => {
    const onError = onErrorOfFirst()
    const { seen, next } = failedNext()
    try {
      await onError(poisoned, TYPED, next)
    } catch {
      // judged by what next got
    }
    expect(seen).toEqual([MASKED])
  })

  test('next is called at once: before any use of $ and before the handler waits for anything', async () => {
    const onError = onErrorOfFirst()
    const { seen, next } = failedNext()
    const running = (async () => onError(poisoned, TYPED, next))().catch(() => {})
    const seenAtOnce = [...seen]
    await running
    expect(seenAtOnce).toEqual([MASKED])
  })
})

describe('a4 every /quiz form answers with no text, context or exit code, and no run reaches core', () => {
  for (const [name, args] of [...QUIZ_FORMS, ['stats', 'stats'], ['calibrate', 'calibrate']] as [string, string][]) {
    test(name, async ($, on) => {
      const w = world(on, [])
      const models = countModel(on)
      await started($, w)
      const done = await quiz($, w, models, args)
      expect([done.answered.text, done.answered.context, done.answered.exitCode]).toEqual([undefined, undefined, undefined])
      expect(w.coreRuns).toEqual([])
    })
  }
})

describe('a5 interactive: bare, answer, send and skip each give the one fixed not-wired notice', () => {
  test('the notice text is pinned', () => {
    expect(notices.notWired).toBe(NOT_WIRED)
  })

  for (const [name, args] of QUIZ_FORMS) {
    test(`${name}: exactly one notice, no model call, no write, no git, no row`, async ($, on) => {
      const w = world(on, [])
      const models = countModel(on)
      await started($, w)
      const done = await quiz($, w, models, args)
      expect(done.shown).toEqual([NOT_WIRED])
      expect([done.models, done.writes, done.git, w.placed.length]).toEqual([0, 0, 0, 0])
    })
  }
})

describe('a6 stats and calibrate keep their own reserved notices', () => {
  test('the notice texts are pinned', () => {
    expect([notices.statsLater, notices.calibrateLater]).toEqual([STATS_LATER, CALIBRATE_LATER])
  })

  test('stats: its reserved notice, nothing else', async ($, on) => {
    const w = world(on, [])
    const models = countModel(on)
    await started($, w)
    const done = await quiz($, w, models, 'stats')
    expect(done.shown).toEqual([STATS_LATER])
    expect([done.models, done.writes, done.git]).toEqual([0, 0, 0])
  })

  test('calibrate with devMode on: its reserved notice, no model call', { options: { devMode: true } }, async ($, on) => {
    const w = world(on, [])
    const models = countModel(on)
    await started($, w)
    const done = await quiz($, w, models, 'calibrate')
    expect(done.shown).toEqual([CALIBRATE_LATER])
    expect([done.models, done.writes, done.git]).toEqual([0, 0, 0])
  })

  test('calibrate with devMode off is an answer: the not-wired notice', async ($, on) => {
    const w = world(on, [])
    const models = countModel(on)
    await started($, w)
    const done = await quiz($, w, models, 'calibrate')
    expect(done.shown).toEqual([NOT_WIRED])
    expect([done.models, done.writes, done.git]).toEqual([0, 0, 0])
  })
})

describe('a7 headless (claude -p): no row can show, so /quiz says so and does nothing else', () => {
  for (const [name, args] of [['bare', ''], ['send', 'send'], ['skip', 'skip']] as [string, string][]) {
    test(`${name}: the no-surface notice, no model call, no write, no row`, async ($, on) => {
      const w = world(on, [])
      const models = countModel(on)
      await started($, w, HEADLESS)
      const done = await quiz($, w, models, args)
      expect(done.shown).toEqual([NOTICES.noSurface])
      expect([done.models, done.writes, done.git, w.placed.length]).toEqual([0, 0, 0, 0])
    })
  }

  for (const [name, args] of [['a one-line answer', ANSWER_ONE], ['a three-line answer', ANSWER_THREE]] as [string, string][]) {
    test(`${name}: the retype notice, not saved, no model call, no row`, async ($, on) => {
      const w = world(on, [])
      const models = countModel(on)
      await started($, w, HEADLESS)
      const done = await quiz($, w, models, args)
      expect(done.shown).toEqual([NOTICES.noSurfaceAnswer])
      expect([done.models, done.writes, done.git, w.placed.length]).toEqual([0, 0, 0, 0])
    })
  }

  test('stats: still its reserved notice', async ($, on) => {
    const w = world(on, [])
    const models = countModel(on)
    await started($, w, HEADLESS)
    expect((await quiz($, w, models, 'stats')).shown).toEqual([STATS_LATER])
  })

  test('calibrate with devMode on: still its reserved notice', { options: { devMode: true } }, async ($, on) => {
    const w = world(on, [])
    const models = countModel(on)
    await started($, w, HEADLESS)
    expect((await quiz($, w, models, 'calibrate')).shown).toEqual([CALIBRATE_LATER])
  })
})

describe('a8 no leak: what was typed is in no notice, debug line, status or answer', () => {
  for (const start of [INTERACTIVE, HEADLESS]) {
    test(`${start.isInteractive ? 'interactive' : 'headless'}: every form, CANARY nowhere`, async ($, on) => {
      const w = world(on, [])
      const models = countModel(on)
      await started($, w, start)
      const answers: CommandRunResult[] = []
      let noticeCount = 0
      for (const [, args] of QUIZ_FORMS) {
        const done = await quiz($, w, models, args)
        answers.push(done.answered)
        noticeCount += done.shown.length
      }
      const everything = JSON.stringify({ logs: w.logs, statuses: w.statuses, answers })
      expect(everything.includes('CANARY')).toBe(false)
      for (const answer of ANSWERS) expect(everything.includes(answer)).toBe(false)
      // each form said something (a notice), so the check above looked at real output
      expect(noticeCount).toBe(QUIZ_FORMS.length)
    })
  }
})

describe('a9 /quiz with a quiz running in this session', () => {
  test('/quiz gives its notice and does not pause the quiz; a normal prompt afterwards still does', async ($, on) => {
    const w = world(on, [])
    const models = countModel(on)
    w.fs.store.set(ACTIVE, fileText(quizOf({ sessionId: SESSION }), 1))
    await started($, w)

    const done = await quiz($, w, models, ANSWER_ONE)
    expect(done.shown).toEqual([NOT_WIRED])
    expect(done.writes).toBe(0)
    expect(JSON.parse(w.fs.store.get(ACTIVE)!).quiz.isPaused).toBe(false)

    const entered = await $.prompt.submit(prompt('fix the login bug'))
    await w.settle()
    expect(entered).toEqual({ text: 'fix the login bug' })
    expect(JSON.parse(w.fs.store.get(ACTIVE)!).quiz.isPaused).toBe(true)
  })
})

describe('a10 placed rows: only this plugin\'s own rows are drawn by it', () => {
  // beneath every plugin: what a row is when no plugin drew it
  const drawBeneath = (on: On) => {
    on('ui.render', { component: 'Placed' }, ($, e) => drawRow($.ui.resolve(e), ['beneath']))
  }
  const drawnText = async ($: Engine, props: { id: string; plugin: string }) => {
    const ui = await $.ui.mount({ plugin: ME, surface: 'terminal', component: 'Placed', props })
    return (await ui.findAll({ type: 'Text' })).map(found => found.text)
  }

  test('another plugin\'s row goes beneath, untouched', async ($, on) => {
    const w = world(on, [])
    drawBeneath(on)
    await started($, w)
    expect(await drawnText($, { id: 'quiz-1', plugin: 'other-plugin' })).toEqual(['beneath'])
  })

  test('an id this load never placed goes beneath', async ($, on) => {
    const w = world(on, [])
    drawBeneath(on)
    await started($, w)
    expect(await drawnText($, { id: 'quiz-unknown-1', plugin: ME })).toEqual(['beneath'])
  })

  test('no /quiz form places a row in 3i4a', async ($, on) => {
    const w = world(on, [])
    const models = countModel(on)
    await started($, w)
    for (const [, args] of [...QUIZ_FORMS, ['stats', 'stats']] as [string, string][]) await quiz($, w, models, args)
    expect(w.placed).toEqual([])
  })
})
