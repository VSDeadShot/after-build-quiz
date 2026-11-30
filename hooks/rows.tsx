import type { ElementTable } from 'claude-code'

// Placed rows (SPEC 8): the only channel for quiz content. The text lives here, in memory; the engine is
// handed an id and asks for the drawing. Nothing here logs, and no text ever leaves but through drawRow.

const PLUGIN = 'after-build-quiz'
const BREAK = /\r\n|[\n\r\p{Zl}\p{Zp}]/u
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g // the engine refuses a row that holds one

export type Place = (id: string) => Promise<{ isPlaced: boolean }>

export type Rows = {
  add: (text: string) => string // the new row's id
  linesOf: (props: { id: string; plugin: string }) => readonly string[] | undefined
  drop: (id: string) => void
}

export const toLines = (text: string): string[] =>
  text.split(BREAK).map(line => line.replace(/\t/g, '    ').replace(CONTROL, '') || ' ')

// `load` names this plugin load (3i4: the clock at registration). The engine answers an id it knows with the
// row that stands, so an id used before a reload would draw new content up in the old row's place.
export const makeRows = (load: string): Rows => {
  const name = load.replace(/[^A-Za-z0-9_-]/g, '_').slice(-40)
  const content = new Map<string, readonly string[]>()
  let count = 0
  return {
    add: text => {
      const id = `quiz-${name}-${++count}`
      content.set(id, toLines(text))
      return id
    },
    linesOf: ({ id, plugin }) => (plugin === PLUGIN ? content.get(id) : undefined),
    drop: id => { content.delete(id) },
  }
}

// True: a surface draws the row. Otherwise its content is dropped: the engine keeps such a row for a surface
// that attaches later, and would draw it then. Never throws.
export const showRow = async (rows: Rows, place: Place, text: string): Promise<boolean> => {
  const id = rows.add(text)
  try {
    if ((await place(id)).isPlaced) return true
  } catch {
    // not placed
  }
  rows.drop(id)
  return false
}

export const drawRow = ({ Box, Text }: Pick<ElementTable, 'Box' | 'Text'>, lines: readonly string[]) => (
  <Box flexDirection="column">
    {lines.map(line => <Text>{line}</Text>)}
  </Box>
)
