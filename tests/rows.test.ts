import { describe, expect, test } from 'claude-code/testing'
import type { RenderSurface } from 'claude-code'

import { drawRow, makeRows, showRow, toLines } from '../hooks/rows.tsx'
import type { Place } from '../hooks/rows.tsx'

// Placed rows are the only channel for quiz content (SPEC 8). The text lives in module memory alone; the
// engine is handed an id. Every private string here starts with CANARY.

const ME = 'after-build-quiz'
const OURS = (id: string) => ({ id, plugin: ME })
const placedOk: Place = async () => ({ isPlaced: true })
const CONTROLS = Array.from({ length: 0xa0 }, (_, code) => code).filter(code => code < 0x20 || code >= 0x7f)
const isControl = (text: string) => [...text].some(char => CONTROLS.includes(char.codePointAt(0)!))

describe('toLines: text as a row can draw it', () => {
  for (const [name, text, lines] of [
    ['one line', 'the delay doubles', ['the delay doubles']],
    ['two lines', 'first\nsecond', ['first', 'second']],
    ['Windows line ends', 'first\r\nsecond', ['first', 'second']],
    ['old Mac line ends', 'first\rsecond', ['first', 'second']],
    ['Unicode line and paragraph separators', 'a\u2028b\u2029c', ['a', 'b', 'c']],
    ['a blank line is drawn as a blank line', 'first\n\nthird', ['first', ' ', 'third']],
    ['indentation is kept', 'if (x)\n    return', ['if (x)', '    return']],
    ['a tab is four spaces', '\tx\ty', ['    x    y']],
    ['an escape sequence loses its control character', 'a\u001b[31mred\u0007', ['a[31mred']],
    ['C1 controls and DEL go too', 'a\u0085b\u009fc\u007fd', ['abcd']],
    ['accents, dashes, quotes and emoji are kept', 'naïve — \u201Cx\u201D 🎯', ['naïve — \u201Cx\u201D 🎯']],
    ['a line of controls only is a blank line', 'a\n\u0000\u0001\nb', ['a', ' ', 'b']],
    ['nothing at all is one blank line', '', [' ']],
  ] as [string, string, string[]][]) {
    test(name, () => { expect(toLines(text)).toEqual(lines) })
  }

  test('no control character is left, whichever it is', () => {
    for (const code of CONTROLS) {
      const lines = toLines(`a${String.fromCharCode(code)}b`)
      expect([code, lines.length > 0 && lines.some(isControl)]).toEqual([code, false])
      expect([code, lines.join('').replace(/ /g, '')]).toEqual([code, 'ab'])
    }
  })

  test('a long text is whole: 51 lines, and one line of 3,000 characters', () => {
    const many = Array.from({ length: 51 }, (_, i) => `L${i} ${'abcdefghij '.repeat(5).trim()}`)
    expect(toLines(many.join('\n'))).toEqual(many)
    expect(toLines('x'.repeat(3000))).toEqual(['x'.repeat(3000)])
  })
})

describe('makeRows: content by id, in memory', () => {
  test('a row is drawn from its id, for this plugin only', () => {
    const rows = makeRows('load1')
    const id = rows.add('CANARY-Q1 why?\nsecond')
    expect(rows.linesOf(OURS(id))).toEqual(['CANARY-Q1 why?', 'second'])
    expect(rows.linesOf({ id, plugin: 'other-plugin' })).toBeUndefined()
    expect(rows.linesOf(OURS('row-unknown'))).toBeUndefined()
  })

  test('each row has an id of its own, even for the same text; the earlier rows stay', () => {
    const rows = makeRows('load1')
    const ids = Array.from({ length: 60 }, (_, i) => rows.add(i === 59 ? 'same' : `text ${i}`))
    ids.push(rows.add('same'))
    expect(new Set(ids).size).toBe(61)
    expect(rows.linesOf(OURS(ids[0]!))).toEqual(['text 0'])
    expect(rows.linesOf(OURS(ids[60]!))).toEqual(['same'])
  })

  // the engine answers an id it already knows with the row that stands, so after a plugin reload a reused
  // id would draw the new question up in the old row's place
  test('two loads never share an id', () => {
    const one = makeRows('load1')
    const two = makeRows('load2')
    const first = Array.from({ length: 30 }, () => one.add('a'))
    const second = Array.from({ length: 30 }, () => two.add('a'))
    expect(new Set([...first, ...second]).size).toBe(60)
    expect(two.linesOf(OURS(first[0]!))).toBeUndefined()
  })

  test('an id is 1 to 64 letters, digits, _ and -, whatever the load is called, and never holds content', () => {
    for (const load of ['load1', '1764517200000', '', 'a b/c:d\\é', 'x'.repeat(200)]) {
      const id = makeRows(load).add('CANARY-KP1')
      expect([load, /^[A-Za-z0-9_-]{1,64}$/.test(id), id.includes('CANARY')]).toEqual([load, true, false])
    }
  })

  test('two long load names that differ only at the end still share no id', () => {
    expect(makeRows(`${'x'.repeat(200)}1`).add('a') === makeRows(`${'x'.repeat(200)}2`).add('a')).toBe(false)
  })

  test('a dropped row draws nothing; the others stay', () => {
    const rows = makeRows('load1')
    const gone = rows.add('CANARY-KP1')
    const kept = rows.add('kept')
    rows.drop(gone)
    expect(rows.linesOf(OURS(gone))).toBeUndefined()
    expect(rows.linesOf(OURS(kept))).toEqual(['kept'])
  })
})

describe('showRow: place it, or let go of it', () => {
  test('placed: true; the place call is handed the id alone, and the content is there by then (a row may be drawn at once)', async () => {
    const rows = makeRows('load1')
    const seen: { args: unknown[]; lines: readonly string[] | undefined }[] = []
    const place = async (...args: unknown[]) => {
      seen.push({ args, lines: rows.linesOf(OURS(args[0] as string)) })
      return { isPlaced: true as const }
    }
    expect(await showRow(rows, place, 'CANARY-Q1 why?')).toBe(true)
    expect(seen.length).toBe(1)
    expect(seen[0]!.args.length).toBe(1)
    expect(JSON.stringify(seen[0]!.args)).not.toContain('CANARY')
    expect(seen[0]!.lines).toEqual(['CANARY-Q1 why?'])
    expect(rows.linesOf(OURS(seen[0]!.args[0] as string))).toEqual(['CANARY-Q1 why?'])
  })

  test('a second row leaves the first as it was', async () => {
    const rows = makeRows('load1')
    const ids: string[] = []
    const place: Place = async id => { ids.push(id); return { isPlaced: true } }
    await showRow(rows, place, 'one')
    await showRow(rows, place, 'two')
    expect(ids.map(id => rows.linesOf(OURS(id)))).toEqual([['one'], ['two']])
  })

  // the engine keeps such a row for a surface that attaches later: with its content kept, it would be
  // revealed then, after a notice said it could not be shown
  for (const [name, answer] of [
    ['no surface', { isPlaced: false, reason: 'no-surface' }],
    ['a row that stands for a surface yet to attach', { isPlaced: false, reason: 'no-surface', requestId: 'r1' }],
  ] as const) {
    test(`not placed (${name}): false, and nothing is left to draw`, async () => {
      const rows = makeRows('load1')
      const ids: string[] = []
      expect(await showRow(rows, async id => { ids.push(id); return answer }, 'CANARY-KP1')).toBe(false)
      expect(ids.map(id => rows.linesOf(OURS(id)))).toEqual([undefined])
    })
  }

  for (const [name, fail] of [
    ['rejects', async () => { throw new Error('place refused: CANARY-ERR') }],
    ['throws', () => { throw new Error('place refused: CANARY-ERR') }],
  ] as [string, () => never][]) {
    test(`a place call that ${name}: false, nothing thrown, nothing left to draw`, async () => {
      const rows = makeRows('load1')
      const ids: string[] = []
      expect(await showRow(rows, id => { ids.push(id); return fail() }, 'CANARY-KP1')).toBe(false)
      expect(ids.map(id => rows.linesOf(OURS(id)))).toEqual([undefined])
    })
  }

  test('types: place answers whether the row is drawn', () => {
    // @ts-expect-error an answer without isPlaced
    const wrong: Place = async () => ({})
    void wrong
    void placedOk
  })
})

describe('drawRow: the engine draws it', () => {
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as RenderSurface[]) {
    test(`${surface}: one Text per line, in order, as given`, async ($, on) => {
      const lines = ['if (x)', '    return', ' ', 'naïve — 🎯']
      on('ui.render', { component: 'Placed' }, ($, e) => drawRow($.ui.resolve(e), lines))
      const ui = await $.ui.mount({ plugin: ME, surface, component: 'Placed', props: OURS('row-1') })
      expect((await ui.find({ type: 'Box' }))?.props).toEqual({ flexDirection: 'column' })
      expect((await ui.findAll({ type: 'Text' })).map(found => found.text)).toEqual(lines)
    })
  }

  test('a text full of control characters is still drawn: the engine refuses none of it', async ($, on) => {
    const every = `start${CONTROLS.map(code => String.fromCharCode(code)).join('x')}end\u001b[2J\u001b]0;title\u0007`
    on('ui.render', { component: 'Placed' }, ($, e) => drawRow($.ui.resolve(e), toLines(every)))
    const ui = await $.ui.mount({ plugin: ME, surface: 'terminal', component: 'Placed', props: OURS('row-1') })
    const drawn = (await ui.findAll({ type: 'Text' })).map(found => found.text).join('')
    expect([drawn.startsWith('start'), drawn.includes('end[2J'), isControl(drawn)]).toEqual([true, true, false])
  })
})
