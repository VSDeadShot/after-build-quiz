import { describe, expect, test } from 'claude-code/testing'

import { makeLine } from '../hooks/line.ts'

// a promise the test opens by hand
const gateOf = () => {
  let open!: () => void
  const gate = new Promise<void>(resolve => { open = resolve })
  return { gate, open }
}

// lets everything that can run without a gate run
const drain = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }

describe('makeLine: one step at a time', () => {
  test('a step starts only after the one before it has finished', async () => {
    const line = makeLine()
    const seen: string[] = []
    const { gate, open } = gateOf()
    const first = line(async () => { seen.push('first starts'); await gate; seen.push('first ends') })
    const second = line(async () => { seen.push('second') })

    await drain()
    expect(seen).toEqual(['first starts'])

    open()
    await first
    await second
    expect(seen).toEqual(['first starts', 'first ends', 'second'])
  })

  test('steps run in the order they were given, one added while another runs included', async () => {
    const line = makeLine()
    const seen: number[] = []
    const { gate, open } = gateOf()
    void line(async () => { await gate; seen.push(1) })
    void line(async () => { seen.push(2) })
    await drain()
    const last = line(async () => { seen.push(3) })

    open()
    await last
    expect(seen).toEqual([1, 2, 3])
  })

  test('a step may add another without waiting for it: it goes behind the steps already waiting', async () => {
    const line = makeLine()
    const seen: string[] = []
    let inner: Promise<unknown> = Promise.resolve()
    const outer = line(async () => {
      inner = line(async () => { seen.push('added by the first') })
      seen.push('first')
    })
    const second = line(async () => { seen.push('second') })

    await outer
    await second
    await inner
    expect(seen).toEqual(['first', 'second', 'added by the first'])
  })

  test('two lines do not wait for each other', async () => {
    const { gate, open } = gateOf()
    const held = makeLine()(async () => { await gate; return 'held' })

    expect(await makeLine()(async () => 'free')).toBe('free')
    open()
    expect(await held).toBe('held')
  })
})

describe('makeLine: what the caller gets back', () => {
  test("each caller gets its own step's result, false, 0 and null included", async () => {
    const line = makeLine()
    const results = await Promise.all([
      line(async () => 'text'), line(async () => false), line(async () => 0), line(async () => null),
    ])
    expect(results).toEqual(['text', false, 0, null])
  })

  test('a step that rejects: its caller gets undefined, and the steps after it still run', async () => {
    const line = makeLine()
    const failed = line(async () => { throw new Error('boom') })
    const after = line(async () => 'ran')
    expect(await failed).toBeUndefined()
    expect(await after).toBe('ran')
  })

  test('a step that throws before it returns a promise is the same', async () => {
    const line = makeLine()
    const failed = line((): Promise<string> => { throw new Error('boom') })
    const after = line(async () => 'ran')
    expect(await failed).toBeUndefined()
    expect(await after).toBe('ran')
  })

  test('types: a result may be undefined (the step may have failed), so callers must handle it', () => {
    const typed = () => {
      // @ts-expect-error number | undefined is not number
      const wrong: Promise<number> = makeLine()(async () => 1)
      const right: Promise<number | undefined> = makeLine()(async () => 1)
      void wrong
      void right
    }
    expect(typeof typed).toBe('function')
  })
})
