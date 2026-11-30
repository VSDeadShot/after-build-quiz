import { describe, expect, test } from 'claude-code/testing'

import { parseArgs } from '../hooks/args.ts'
import type { QuizArgs } from '../hooks/args.ts'
import { resumesQuiz } from '../hooks/pause.ts'

// SPEC 4: what follows `/quiz`. A subcommand is one only when it is the entire argument.

const answer = (text: string): QuizArgs => ({ kind: 'answer', text })
const is = (args: string, expected: QuizArgs, devMode = false) => {
  test(`${JSON.stringify(args)}${devMode ? ' (devMode)' : ''}`, () => { expect(parseArgs(args, devMode)).toEqual(expected) })
}

describe('parseArgs: no argument', () => {
  for (const args of ['', ' ', '   \t ', '\n', '\r\n ']) is(args, { kind: 'bare' })
})

describe('parseArgs: subcommands, only as the entire argument', () => {
  for (const kind of ['skip', 'send', 'stats'] as const) {
    is(kind, { kind })
    is(`  ${kind} `, { kind })
    is(`${kind}\n`, { kind })
    is(kind, { kind }, true)
    is(`${kind} it`, answer(`${kind} it`))
    is(`please ${kind}`, answer(`please ${kind}`))
    is(`${kind}.`, answer(`${kind}.`))
    is(`${kind}\nsecond line`, answer(`${kind}\nsecond line`))
    is(`${kind}s`, answer(`${kind}s`))
    // in any case (user, 2026-11-30)
    is(kind.toUpperCase(), { kind })
    is(` ${kind[0]!.toUpperCase()}${kind.slice(1)} `, { kind })
    is(`${kind.toUpperCase()} it`, answer(`${kind.toUpperCase()} it`))
  }
})

describe('parseArgs: calibrate is a subcommand with devMode on only', () => {
  is('calibrate', { kind: 'calibrate' }, true)
  is(' calibrate\n', { kind: 'calibrate' }, true)
  is('Calibrate', { kind: 'calibrate' }, true)
  is('CALIBRATE', answer('CALIBRATE'))
  is('calibrate', answer('calibrate'))
  is('calibrate the grader', answer('calibrate the grader'), true)
})

describe('parseArgs: an answer, as it was typed', () => {
  is('The delay doubles.', answer('The delay doubles.'))
  is('  The delay doubles.  ', answer('The delay doubles.'))
  is('two  spaces   inside', answer('two  spaces   inside'))
  is('first\n    indented\n\nlast', answer('first\n    indented\n\nlast'))
  is('first\r\nsecond', answer('first\nsecond'))
  is('first\rsecond', answer('first\nsecond'))
  is('\tif (x)', answer('if (x)'))
  is('/quiz skip', answer('/quiz skip'))
  is('"skip"', answer('"skip"'))
  is('idk', answer('idk'))
  is('constructor', answer('constructor'))
  is('__proto__', answer('__proto__'))
  is('toString', answer('toString'), true)
})

describe('parseArgs agrees with resumesQuiz: skip, stats and calibrate alone leave a paused quiz as it is', () => {
  for (const devMode of [false, true]) {
    for (const args of ['', 'skip', ' skip ', 'SKIP', 'send', 'Send', 'stats', 'Stats', 'calibrate', 'Calibrate', 'skip it', 'The delay doubles.', 'a\nb']) {
      test(`${JSON.stringify(args)}${devMode ? ' (devMode)' : ''}`, () => {
        const { kind } = parseArgs(args, devMode)
        expect(kind === 'bare' || kind === 'send' || kind === 'answer').toBe(resumesQuiz(args, devMode))
      })
    }
  }
})
