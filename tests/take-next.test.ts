import { describe, expect, test } from 'claude-code/testing'

import type { Run } from '../hooks/git.ts'
import { safeDataDirOf } from '../hooks/paths.ts'
import { emptyQueue, loadQueue, takeNext } from '../hooks/queue.ts'
import type { Queue, QueueEntry, QueueIO } from '../hooks/queue.ts'
import { memoryFs } from './fake-git.ts'

// takeNext is /quiz's pick: load the queue, selectNext, save what selecting expired (SPEC 3, 4).

const DATA = safeDataDirOf('C:/data/.after-build-quiz', { isSafe: true })
const MAIN = `${DATA}/queue.json`
const TMP = `${DATA}/queue.json.tmp`
const ASIDE = `${DATA}/queue.corrupt-2026-11-30T14-00-00-000Z.json`
const NOW = '2026-11-30T14:00:00.000Z'

const entryOf = (letter: string, day: number, extra: Partial<QueueEntry> = {}): QueueEntry => ({
  repo: 'C:/work/foo', repoName: 'foo', hash: letter.repeat(40), parent: null, subject: `commit ${letter}`,
  committedAt: `2026-11-0${day}T10:00:00Z`, queuedAt: `2026-11-0${day}T10:00:01Z`, source: 'claude-code',
  codeLines: 20, codeFiles: 1, ...extra,
})
const OLDEST = entryOf('a', 1)
const MIDDLE = entryOf('b', 2)
const NEWEST = entryOf('c', 3)
const ALL = [OLDEST, MIDDLE, NEWEST]

const queueOf = (pending: QueueEntry[], seq = 4): Queue => ({ ...emptyQueue(), seq, pending })
const fileOf = (queue: Queue) => JSON.stringify(queue)

// git as cat-file -e answers: 128 for the hashes named missing
const checkOf = (missing: QueueEntry[] = [], goneRepos: string[] = []) => {
  const asked: string[] = []
  const run: Run = async argv => {
    const hash = String(argv.at(-1)).replace('^{commit}', '')
    asked.push(hash)
    const isMissing = missing.some(one => one.hash === hash)
    return { exitCode: isMissing ? 128 : 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
  }
  return { check: { run, exists: async (path: string) => !goneRepos.includes(path) }, asked }
}

const onDisk = async (io: QueueIO) => (await loadQueue(io, DATA, NOW)).queue

describe('takeNext: the pick', () => {
  test('the newest pending commit that still exists is taken; nothing expired, so nothing is written', async () => {
    const fs = memoryFs({ [MAIN]: fileOf(queueOf(ALL)) })
    const { check, asked } = checkOf()
    const taken = await takeNext(fs.io, DATA, NOW, check)
    expect(taken).toEqual({ queue: queueOf(ALL), entry: NEWEST })
    expect(asked).toEqual([NEWEST.hash])
    expect(fs.writes).toEqual([])
  })

  test('taking does not remove: the same commit is taken again', async () => {
    const fs = memoryFs({ [MAIN]: fileOf(queueOf(ALL)) })
    await takeNext(fs.io, DATA, NOW, checkOf().check)
    const again = await takeNext(fs.io, DATA, NOW, checkOf().check)
    expect(again.entry).toEqual(NEWEST)
    expect((await onDisk(fs.io)).pending).toEqual(ALL)
  })

  test('a skipped commit ranks behind the ones never skipped', async () => {
    const skipped = { ...NEWEST, skippedAt: '2026-11-20T10:00:00.000Z' }
    const fs = memoryFs({ [MAIN]: fileOf(queueOf([OLDEST, MIDDLE, skipped])) })
    expect((await takeNext(fs.io, DATA, NOW, checkOf().check)).entry).toEqual(MIDDLE)
  })

  test('the newer of the two queue copies is the one taken from', async () => {
    const fs = memoryFs({ [MAIN]: fileOf(queueOf([OLDEST], 4)), [TMP]: fileOf(queueOf([OLDEST, MIDDLE], 5)) })
    expect((await takeNext(fs.io, DATA, NOW, checkOf().check)).entry).toEqual(MIDDLE)
  })
})

describe('takeNext: missing commits expire on the way, and that is saved', () => {
  test('a missing newest commit: expired on disk (missing), saved once with the next seq; the next one is taken', async () => {
    const fs = memoryFs({ [MAIN]: fileOf(queueOf(ALL)) })
    const { check, asked } = checkOf([NEWEST])
    const taken = await takeNext(fs.io, DATA, NOW, check)

    expect(taken.entry).toEqual(MIDDLE)
    expect(asked).toEqual([NEWEST.hash, MIDDLE.hash])
    expect(fs.writes).toEqual([TMP, MAIN])
    const saved = await onDisk(fs.io)
    expect([saved.seq, saved.pending, saved.expiredByReason]).toEqual([5, [OLDEST, MIDDLE], { cap: 0, missing: 1, ungrounded: 0 }])
    expect(saved.expired).toEqual([{
      repo: 'C:/work/foo', repoName: 'foo', hash: NEWEST.hash, subject: 'commit c',
      reason: 'missing', detail: 'commit not found', expiredAt: NOW,
    }])
    expect(taken.queue).toEqual(saved)
  })

  test('every commit missing: none is taken, all are expired in one save', async () => {
    const fs = memoryFs({ [MAIN]: fileOf(queueOf(ALL)) })
    const taken = await takeNext(fs.io, DATA, NOW, checkOf(ALL).check)
    expect(taken.entry).toBeUndefined()
    expect(fs.writes).toEqual([TMP, MAIN])
    const saved = await onDisk(fs.io)
    expect([saved.seq, saved.pending, saved.expiredCount]).toEqual([5, [], 3])
  })

  test('a repo folder that is gone: its commit expires without a git call, the other is taken', async () => {
    const elsewhere = entryOf('d', 4, { repo: 'C:/work/gone', repoName: 'gone' })
    const fs = memoryFs({ [MAIN]: fileOf(queueOf([OLDEST, elsewhere])) })
    const { check, asked } = checkOf([], ['C:/work/gone'])
    const taken = await takeNext(fs.io, DATA, NOW, check)
    expect([taken.entry, asked]).toEqual([OLDEST, [OLDEST.hash]])
    expect((await onDisk(fs.io)).expired.map(one => one.detail)).toEqual(['repo folder not found'])
  })

  test('git cannot run: the pick is kept and taken, nothing expires, nothing is written', async () => {
    const fs = memoryFs({ [MAIN]: fileOf(queueOf(ALL)) })
    const run: Run = async () => { throw new Error('spawn git ENOENT') }
    const taken = await takeNext(fs.io, DATA, NOW, { run, exists: async () => true })
    expect(taken).toEqual({ queue: queueOf(ALL), entry: NEWEST })
    expect(fs.writes).toEqual([])
  })

  test('the save fails: the pick is still taken; the queue given back is the one on disk', async () => {
    const fs = memoryFs({ [MAIN]: fileOf(queueOf(ALL)) })
    const io: QueueIO = { ...fs.io, write: async () => { throw new Error('ENOSPC') } }
    const taken = await takeNext(io, DATA, NOW, checkOf([NEWEST]).check)
    expect(taken).toEqual({ queue: queueOf(ALL), entry: MIDDLE })
    expect(await onDisk(fs.io)).toEqual(queueOf(ALL))
  })
})

describe('takeNext: nothing to take', () => {
  for (const [name, files] of [
    ['no queue.json', {}],
    ['an empty queue', { [MAIN]: fileOf(queueOf([], 4)) }],
  ] as [string, Record<string, string>][]) {
    test(`${name}: no commit, no notice, no git call, nothing written`, async () => {
      const fs = memoryFs(files)
      const { check, asked } = checkOf()
      const taken = await takeNext(fs.io, DATA, NOW, check)
      expect([taken.entry, taken.notice, taken.queue.pending, taken.queue.seq]).toEqual([undefined, undefined, [], name === 'no queue.json' ? 0 : 4])
      expect([asked, fs.writes]).toEqual([[], []])
    })
  }

  test('an unreadable queue.json is not used, even with a valid .tmp copy: no commit, a notice, no git call, nothing written', async () => {
    const fs = memoryFs({ [TMP]: fileOf(queueOf(ALL)) })
    fs.makeUnreadable(MAIN)
    const { check, asked } = checkOf()
    const taken = await takeNext(fs.io, DATA, NOW, check)
    expect([taken.entry, taken.queue]).toEqual([undefined, emptyQueue()])
    expect(taken.notice).toContain('could not read queue.json')
    expect([asked, fs.writes]).toEqual([[], []])
  })

  test('a corrupt queue.json is copied aside: no commit, a notice that names the copy', async () => {
    const fs = memoryFs({ [MAIN]: '{ broken' })
    const taken = await takeNext(fs.io, DATA, NOW, checkOf().check)
    expect(taken.entry).toBeUndefined()
    expect(taken.notice).toContain('queue.corrupt-2026-11-30T14-00-00-000Z.json')
    expect(fs.store.get(ASIDE)).toBe('{ broken')
    expect(fs.writes).toEqual([ASIDE])
  })

  test('a corrupt queue.json that cannot be copied aside: no commit, a notice, the file as it was', async () => {
    const fs = memoryFs({ [MAIN]: '{ broken' })
    const io: QueueIO = { ...fs.io, write: async () => { throw new Error('EACCES') } }
    const taken = await takeNext(io, DATA, NOW, checkOf().check)
    expect(taken.entry).toBeUndefined()
    expect(taken.notice).toContain('could not be copied aside')
    expect(fs.store.get(MAIN)).toBe('{ broken')
  })

  test('a file system that fails every call never throws: no commit, a notice', async () => {
    const broken: QueueIO = {
      read: async () => { throw new Error('EIO') },
      write: async () => { throw new Error('EIO') },
      exists: async () => { throw new Error('EIO') },
    }
    const taken = await takeNext(broken, DATA, NOW, checkOf().check)
    expect([taken.entry, taken.queue]).toEqual([undefined, emptyQueue()])
    expect(taken.notice).toContain('could not read queue.json')
  })
})

describe('takeNext: types', () => {
  test('only a checked data folder is accepted (tsc checks the directive)', () => {
    const unchecked = (io: QueueIO) => {
      // @ts-expect-error a plain string is not a SafeDataDir
      void takeNext(io, 'C:/data', NOW, checkOf().check)
    }
    expect(typeof unchecked).toBe('function')
  })
})
