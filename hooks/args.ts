// What follows `/quiz` (SPEC 4). A subcommand, in any case, is one only when it is the entire argument;
// anything else is an answer, kept as it was typed apart from the space around it and its line ends.
export type QuizArgs =
  | { kind: 'bare' | 'skip' | 'send' | 'stats' | 'calibrate' }
  | { kind: 'answer'; text: string }

export const parseArgs = (args: string, devMode: boolean): QuizArgs => {
  const text = args.replace(/\r\n?/g, '\n').trim()
  const word = text.toLowerCase()
  if (word === '') return { kind: 'bare' }
  if (word === 'skip' || word === 'send' || word === 'stats') return { kind: word }
  if (word === 'calibrate' && devMode) return { kind: word }
  return { kind: 'answer', text }
}
