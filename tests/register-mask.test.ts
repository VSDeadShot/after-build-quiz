import { describe, expect, test } from 'claude-code/testing'
import type { CommandRunInput, CommandRunResult, EngineInterface } from 'claude-code'

import * as registerModule from '../hooks/register.ts'

// SPEC 8 + Acceptance "No leak": `/quiz` masks its own arguments at command.run, before the command runs,
// for every input, including when its hook throws. The plugin's own answering hook sits beneath the mask, so
// the test kit (whose hooks sit beneath every plugin) cannot see what the mask hands down: the mask and its
// `.catch` are exported and checked here with a recording `next`. That the mask is the OUTERMOST /quiz hook
// is checked through the kit in register-quiz.test.ts (the reserved notice comes from the mask's route).
// Every private string here starts with CANARY.

type Next = (e: CommandRunInput) => Promise<CommandRunResult>
type MaskQuiz = (e: CommandRunInput, next: Next, route: (args: string) => void) => Promise<CommandRunResult>
type MaskQuizOnError = ($: EngineInterface, e: CommandRunInput, next: Next) => Promise<CommandRunResult>

// Read through the module namespace so this file loads before the exports exist (red: assertion failures).
const exported = registerModule as unknown as { maskQuiz?: MaskQuiz; maskQuizOnError?: MaskQuizOnError }

// Each test fails on the missing export by an assertion first, never by calling undefined.
const maskQuiz = (): MaskQuiz => { expect(typeof exported.maskQuiz).toBe('function'); return exported.maskQuiz! }
const maskQuizOnError = (): MaskQuizOnError => { expect(typeof exported.maskQuizOnError).toBe('function'); return exported.maskQuizOnError! }

// maskQuizOnError is the .catch handler itself, so it is handed a `$`; it has no use for one.
const NO_ENGINE = {} as EngineInterface

const run = (args: string): CommandRunInput => ({
  command: 'quiz',
  args,
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
})

const FORMS: [string, string][] = [
  ['bare', ''],
  ['skip', 'skip'],
  ['send', 'send'],
  ['stats', 'stats'],
  ['calibrate', 'calibrate'],
  ['a one-line answer', 'CANARY-ONE the delay doubles so the server can recover.'],
  ['a three-line answer', 'CANARY-L1 first line\nCANARY-L2 second\nCANARY-L3 third'],
  ['an answer with Windows line ends', 'CANARY-CR first\r\nCANARY-CR second'],
  ['an answer that is only spaces around a word', '   CANARY-SPACES   '],
]

const recordingNext = (answer: CommandRunResult = {}) => {
  const seen: CommandRunInput[] = []
  const next: Next = async e => { seen.push(e); return answer }
  return { seen, next }
}

describe('maskQuiz: the /quiz mask hook', () => {
  test('is exported, with its .catch', () => {
    expect(typeof exported.maskQuiz).toBe('function')
    expect(typeof exported.maskQuizOnError).toBe('function')
  })

  for (const [name, args] of FORMS) {
    test(`${name}: next gets the arguments blank and everything else as it came; the route gets them as typed`, async () => {
      const { seen, next } = recordingNext()
      const routed: string[] = []
      await maskQuiz()(run(args), next, raw => { routed.push(raw) })
      expect(seen).toEqual([{ ...run(args), args: '' }])
      expect(routed).toEqual([args])
    })
  }

  test('the arguments are blank before the route sees anything: next is called first', async () => {
    const order: string[] = []
    const next: Next = async () => { order.push('next'); return {} }
    await maskQuiz()(run('CANARY-ORDER x'), next, () => { order.push('route') })
    expect(order).toEqual(['next', 'route'])
  })

  test('its own answer has no text, context or exit code, even when the answer beneath had them', async () => {
    const { next } = recordingNext({ text: 'beneath', context: ['CANARY-CONTEXT'], exitCode: 3 })
    const answered = await maskQuiz()(run('CANARY-ANSWER x'), next, () => {})
    expect(answered).toEqual({})
  })

  test('a route that throws changes nothing: the arguments were blanked, the answer is still empty', async () => {
    const { seen, next } = recordingNext()
    const answered = await maskQuiz()(run('CANARY-THROW x'), next, () => { throw new Error('CANARY-ERROR') })
    expect(seen.map(e => e.args)).toEqual([''])
    expect(answered).toEqual({})
  })

  test('a next that throws: the hook fails (so its .catch runs) and the route is not called', async () => {
    const mask = maskQuiz() // outside the try: a missing export fails here, not as a throw the try would count
    const routed: string[] = []
    const next: Next = async () => { throw new Error('beneath failed') }
    let failed = false
    try {
      await mask(run('CANARY-NEXT x'), next, raw => { routed.push(raw) })
    } catch {
      failed = true
    }
    expect([failed, routed]).toEqual([true, []])
  })
})

describe('maskQuizOnError: the mask hook\'s .catch still masks', () => {
  for (const [name, args] of FORMS) {
    test(`${name}: next gets the arguments blank and everything else as it came`, async () => {
      const { seen, next } = recordingNext()
      await maskQuizOnError()(NO_ENGINE, run(args), next)
      expect(seen).toEqual([{ ...run(args), args: '' }])
    })
  }

  test('its answer carries no text or context of its own', async () => {
    const { next } = recordingNext()
    expect(await maskQuizOnError()(NO_ENGINE, run('CANARY-CATCH x'), next)).toEqual({})
  })
})
