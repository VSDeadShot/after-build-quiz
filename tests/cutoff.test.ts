import { describe, expect, test } from 'claude-code/testing'

import { CONNECTORS, looksCutOff } from '../hooks/cutoff.ts'
import type { QType } from '../hooks/log.ts'

// SPEC 4, the cut-off check: local, no model call. `true` means the answer is held as a draft.

const ALL: readonly QType[] = ['why', 'concept', 'explain']
const PROSE: readonly QType[] = ['why', 'explain']

const held = (name: string, answer: string, qtypes: readonly QType[] = ALL) => {
  for (const qtype of qtypes) test(`held (${qtype}): ${name}`, () => { expect(looksCutOff(answer, qtype)).toBe(true) })
}
const sent = (name: string, answer: string, qtypes: readonly QType[] = ALL) => {
  for (const qtype of qtypes) test(`sent (${qtype}): ${name}`, () => { expect(looksCutOff(answer, qtype)).toBe(false) })
}

describe('a finished answer is sent', () => {
  sent('a full stop', 'The delay doubles so the server can recover.')
  sent('an exclamation mark', 'It must not apply twice!')
  sent('a question mark', 'Is it because the write is replayed?')
  sent('three dots end in a full stop', 'The delay doubles...')
  sent('spaces after the full stop', 'The delay doubles.   ')
  sent('a trailing newline does not make it multi-line, and it is finished', 'The delay doubles.\n')
  sent('a closing bracket after the full stop', '(The delay doubles.)')
  sent('a closing quote after the full stop', 'It says "retry later."')
  sent('a closing curly quote after the full stop', 'It says \u201Cretry later.\u201D')
  sent('a closing single quote after the full stop', "It says 'retry later.'")
  sent('a closing backtick after the full stop', 'It returns `null.`')
  sent('several closers after the full stop', 'It says ("retry `later.`")')
})

describe('WHY and EXPLAIN: no ending punctuation is held; CONCEPT is not', () => {
  for (const [name, answer] of [
    ['a sentence with no full stop', 'The delay doubles so the server recovers'],
    ['a closing bracket with no full stop inside', 'The delay doubles (exponential backoff)'],
    ['a closing quote with no full stop inside', 'It says "retry later"'],
    ['a full stop in the middle only', 'The delay doubles. The server recovers'],
    ['a file name at the end', 'The retry lives in src/upload.ts'],
    ['a single character ellipsis is not a full stop', 'The delay doubles\u2026'],
  ] as const) {
    held(name, answer, PROSE)
    sent(name, answer, ['concept'])
  }
  sent('a word', 'idempotency', ['concept'])
  sent('a short phrase', 'exponential backoff with jitter', ['concept'])
  sent('a letter', 'O', ['concept'])
})

describe('any answer ending in a comma, semicolon, colon or hyphen is held', () => {
  held('a comma', 'The delay doubles,')
  held('a semicolon', 'The delay doubles;')
  sent('a semicolon in the middle', 'The delay doubles; the server recovers.')
  held('a colon', 'It protects two things:')
  held('a hyphen', 'The delay doubles -')
  held('a hyphen on a word', 'a half-')
  held('a comma, then spaces', 'The delay doubles,  ')
  sent('a comma in the middle', 'The delay doubles, so it recovers.')
  sent('a hyphen in the middle', 'A well-known write-ahead log.')
  sent('a colon in the middle', 'Two things: time and jitter.')
})

describe('any answer that leaves a bracket or backtick open is held', () => {
  held('a round bracket', 'It retries (with jitter.')
  held('a square bracket', 'It reads items[0.')
  held('a curly bracket', 'It returns { ok: true.')
  held('only the inner one closed', 'It calls f(g(x).')
  held('the wrong kind closed', 'It calls f(x].')
  held('a backtick', 'It calls `retry.')
  held('a third backtick', 'It calls `retry` and `send.')
  held('a closer before it cancels nothing', '1) It retries (with jitter.')
  held('a fence', 'It is ```ts code.')
  sent('brackets closed', 'It calls f(g(x)[0], { ok: true }).')
  sent('backticks closed', 'It calls `retry` and `send`.')
  sent('a fence closed', 'It is ```ts code```.')
  sent('a numbered list: closers that nothing opened', '1) It retries. 2) It backs off.')
  sent('a bracket inside closed backticks is code, not an open bracket', 'The parser splits on `(`.')
  sent('an apostrophe is no quote', "It doesn't apply twice.")
  sent('comparison signs are not brackets', 'It holds when a < b.')
})

describe('any answer ending in a connector word is held', () => {
  // the user's list, 2026-11-30; a literal, so a change to CONNECTORS fails here
  const WORDS = [
    'and', 'or', 'but', 'because', 'so', 'which', 'that', 'to',
    'the', 'a', 'an', 'if', 'when', 'while', 'since', 'unless', 'than', 'is', 'are', 'nor',
  ]
  test('the list, whole', () => { expect([...CONNECTORS].sort()).toEqual([...WORDS].sort()) })

  for (const word of WORDS) held(`"${word}"`, `it doubles ${word}`, ['concept'])
  held('in capitals', 'it doubles BECAUSE')
  held('after a newline-free comma', 'it doubles, and')
  held('the word alone', 'because')
  held('spaces after it', 'it doubles so   ')

  // an answer can end with a preposition: not on the list
  for (const word of ['of', 'in', 'on', 'for', 'with', 'from', 'by', 'as', 'at', 'into']) {
    sent(`the preposition "${word}" is no connector`, `what it depends ${word}`, ['concept'])
  }
  for (const [name, answer] of [
    ['a word that only ends in one: band', 'a rubber band'],
    ['a word that only ends in one: salsa', 'salsa'],
    ['a word that only ends in one: this', 'like this'],
    ['a hyphenated word', 'a logical-and'],
    ['an identifier', 'is_a'],
    ['a member name', 'Object.is'],
    ['a connector in the middle', 'time and jitter'],
    ['in closed backticks', 'the operator `and`'],
    ['in closing quotes', 'the keyword "or"'],
  ] as const) sent(name, answer, ['concept'])
  sent('with its full stop', 'It is the reason that.')
  sent('a question', 'Is that what it is?')
})

describe('"I don\'t know" is never held: it is scored 0 (SPEC 6)', () => {
  for (const answer of [
    "I don't know", 'i dont know', 'IDK', 'idk', 'No idea', 'not sure', "I'm not sure", 'im not sure', '  idk  ', 'idk\n',
    'I don\u2019t know', 'I DON\'T KNOW',
  ]) sent(JSON.stringify(answer), answer)
  // with its own ending it is a finished sentence anyway
  for (const answer of ['idk.', 'No idea!', 'not sure?']) sent(JSON.stringify(answer), answer)

  // the exact phrase (user, 2026-11-30): punctuation is not stripped first, so one cut off after it is held
  for (const answer of ['not sure,', 'idk;', "I don't know:", 'no idea -', 'idk-', 'not sure (', 'idk `']) {
    held(JSON.stringify(answer), answer)
  }
  for (const answer of ['"not sure"', '(idk)', '*idk*']) {
    held(JSON.stringify(answer), answer, PROSE)
    sent(JSON.stringify(answer), answer, ['concept'])
  }
  held('nothing but punctuation is not the phrase', '-')

  // the whole answer only: one that just begins or ends with the phrase is checked like any other
  held('begins with it', "I don't know why the delay doubles", PROSE)
  held('begins with it, then a connector', 'not sure because')
  held('ends with it', 'the delay doubles but not sure', PROSE)
  held('another phrase', 'maybe', PROSE)
})

describe('a multi-line answer is never held', () => {
  sent('no ending', 'The delay doubles\nso the server recovers')
  sent('a comma at the end', 'The delay doubles,\nand then,')
  sent('an open bracket', 'It calls f(\nx')
  sent('a connector', 'It doubles\nbecause')
  sent('old Mac line ends', 'The delay doubles\rbecause')
  sent('Windows line ends', 'The delay doubles\r\nbecause')
  // newlines around one line of text are not a second line
  held('one line with a newline after it', 'The delay doubles because\n')
  held('one line with newlines before it', '\n\nThe delay doubles because')
})
