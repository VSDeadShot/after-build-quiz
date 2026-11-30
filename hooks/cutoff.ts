import type { QType } from './log.ts'
import { IDK_ANSWERS } from './quiz.ts'

// The cut-off check (SPEC 4): does a single-line answer look cut off (Shift+Enter sends it early)? Local,
// no model call. One that does is held as a draft, never graded, so a wrong "yes" costs a `/quiz send`.

// Words an answer does not end on. No prepositions: "what it depends on" is a finished phrase.
export const CONNECTORS: readonly string[] = [
  'and', 'or', 'but', 'because', 'so', 'which', 'that', 'to',
  'the', 'a', 'an', 'if', 'when', 'while', 'since', 'unless', 'than', 'is', 'are', 'nor',
]

const BRACKETS = [['(', ')'], ['[', ']'], ['{', '}']] as const
const FINISHED = /[.!?][)\]}"'`\u2019\u201D]*$/ // closing brackets, quotes or backticks may follow
const LAST_WORD = /(?<![\p{L}\p{N}_.'-])\p{L}+$/u // a whole word, not the end of `is_a`, `Object.is` or `logical-and`

// The exact phrase, in any case and with either apostrophe; punctuation counts, so "not sure," is not it.
const isIdk = (line: string) => IDK_ANSWERS.includes(line.toLowerCase().replace(/\u2019/g, "'"))

// A bracket inside closed backticks is code, and a closer that nothing opened (`1) first`) opens nothing.
const leavesOpen = (line: string): boolean => {
  const prose = line.replace(/`[^`]*`/g, '')
  if (prose.includes('`')) return true
  return BRACKETS.some(([open, close]) => {
    let depth = 0
    for (const char of prose) {
      if (char === open) depth++
      else if (char === close && depth > 0) depth--
    }
    return depth > 0
  })
}

export const looksCutOff = (answer: string, qtype: QType): boolean => {
  const line = answer.trim()
  if (/[\r\n]/.test(line)) return false // a multi-line answer is never held
  if (isIdk(line)) return false // scored 0 as it is (SPEC 6)
  if (/[,;:-]$/.test(line) || leavesOpen(line)) return true
  if (CONNECTORS.includes(LAST_WORD.exec(line)?.[0].toLowerCase() ?? '')) return true
  return qtype !== 'concept' && !FINISHED.test(line)
}
