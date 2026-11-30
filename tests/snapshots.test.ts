import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { compareFolders, folderKey, folderMap, folderPath, type FolderMap } from '../src/main/compare'
import { Scanner } from '../src/main/scanner'
import type { ScanOptions } from '../src/main/validate'

const state = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => state.directory }, shell: { trashItem: vi.fn() } }))

const OPTIONS: ScanOptions = { followLinks: false, skipHidden: false, exclude: [] }

function map(entries: Record<string, [number, number]>): FolderMap {
  return new Map(Object.entries(entries).map(([key, [size, files]]) => [key, { size, files }]))
}

describe('compareFolders', () => {
  const before = map({
    '': [100, 10],
    a: [40, 4],
    'a/x': [40, 4],
    b: [30, 3],
    c: [30, 3],
    'c/deep': [30, 3],
    same: [0, 0]
  })
  const after = map({
    '': [145, 12],
    a: [90, 6],
    'a/x': [50, 5],
    'a/y': [40, 1],
    b: [10, 3],
    same: [0, 2],
    n: [45, 3],
    'n/inner': [45, 3]
  })

  it('lists the folders directly inside the compared one, largest change first', () => {
    const result = compareFolders(before, after, '', 'children', 100)
    expect(result.changes.map((c) => [c.key, c.kind, c.sizeAfter - c.sizeBefore])).toEqual([
      ['a', 'grew', 50],
      ['n', 'added', 45],
      ['c', 'removed', -30],
      ['b', 'shrank', -20]
    ])
    expect(result.counts).toEqual({ grew: 1, shrank: 1, added: 1, removed: 1 })
    expect(result.before).toEqual({ size: 100, files: 10 })
    expect(result.after).toEqual({ size: 145, files: 12 })
  })

  it('leaves out folders whose size did not change, even when their file count did', () => {
    const result = compareFolders(before, after, '', 'children', 100)
    expect(result.changes.some((c) => c.key === 'same')).toBe(false)
  })

  it('lists new and removed folders only where they start when covering every subfolder', () => {
    const keys = compareFolders(before, after, '', 'all', 100).changes.map((c) => c.key)
    expect(keys).toEqual(expect.arrayContaining(['a', 'a/x', 'a/y', 'n', 'c', 'b']))
    expect(keys).not.toContain('n/inner')
    expect(keys).not.toContain('c/deep')
  })

  it('compares below a subfolder and keeps counting past the limit', () => {
    const result = compareFolders(before, after, 'a', 'all', 1)
    expect(result.changes).toHaveLength(1)
    expect(result.changes[0]).toMatchObject({ key: 'a/y', name: 'y', kind: 'added' })
    expect(result.counts).toEqual({ grew: 1, shrank: 0, added: 1, removed: 0 })
  })

  it('reports a compared folder that is new since the snapshot', () => {
    const result = compareFolders(before, after, 'n', 'children', 10)
    expect(result.before).toBeNull()
    expect(result.changes.map((c) => c.kind)).toEqual(['added'])
  })

  it('refuses a folder the current scan does not have', () => {
    expect(() => compareFolders(before, after, 'c', 'children', 10)).toThrow('not part of the current scan')
  })

  it('filters by kind before applying the limit while keeping full counts', () => {
    const result = compareFolders(before, after, '', 'children', 1, 'removed')
    expect(result.changes).toHaveLength(1)
    expect(result.changes[0]).toMatchObject({ key: 'c', kind: 'removed', sizeBefore: 30, sizeAfter: 0 })
    expect(result.counts).toEqual({ grew: 1, shrank: 1, added: 1, removed: 1 })
  })

  it('computes direct-file totals excluding direct child subfolders', () => {
    const b = map({ '': [250, 5], sub: [100, 2] })
    const a = map({ '': [420, 7], sub: [120, 2] })
    const result = compareFolders(b, a, '', 'children', 10)
    expect(result.directFiles).toEqual({
      before: { size: 150, files: 3 },
      after: { size: 300, files: 5 }
    })
  })

  it('breaks size-delta ties deterministically by file delta then key', () => {
    const b = map({ '': [0, 0] })
    const a = map({ '': [20, 5], z: [10, 1], a: [10, 1], m: [10, 3] })
    const result = compareFolders(b, a, '', 'children', 10)
    expect(result.changes.map((c) => c.key)).toEqual(['m', 'a', 'z'])
  })
})

describe('folder keys', () => {
  const root = path.resolve('/scan/root')

  it('converts between paths and keys', () => {
    const inner = path.join(root, 'a', 'b')
    expect(folderKey(root, root)).toBe('')
    expect(folderKey(root, inner)).toBe('a/b')
    expect(folderPath(root, 'a/b')).toBe(inner)
    expect(folderPath(root, '')).toBe(root)
    expect(folderKey(root, `${root}-other`)).toBeNull()
  })

  it('rejects rows whose parent comes later', () => {
    expect(() =>
      folderMap([
        [-1, root, 1, 1],
        [2, 'a', 1, 1]
      ])
    ).toThrow('Invalid parent folder')
  })
})

describe('snapshots on disk', () => {
  let fixture: string
  let scanRoot: string

  beforeEach(async () => {
    vi.resetModules()
    fixture = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'diskgrove-snapshot-test-'))
    state.directory = path.join(fixture, 'user-data')
    scanRoot = path.join(fixture, 'scan')
    await fs.mkdir(path.join(scanRoot, 'keep'), { recursive: true })
    await fs.mkdir(path.join(scanRoot, 'gone', 'inside'), { recursive: true })
    await fs.writeFile(path.join(scanRoot, 'keep', 'a.bin'), 'x'.repeat(100))
    await fs.writeFile(path.join(scanRoot, 'gone', 'inside', 'b.bin'), 'x'.repeat(50))
  })

  afterEach(async () => {
    if (
      path.dirname(fixture) !== (await fs.realpath(os.tmpdir())) ||
      !path.basename(fixture).startsWith('diskgrove-snapshot-test-')
    ) {
      throw new Error('Unexpected fixture path')
    }
    await fs.rm(fixture, { recursive: true, force: true })
  })

  async function scan(scanner: Scanner) {
    await scanner.start(scanRoot)
    return scanner.finish({ total: 0, free: 0 })
  }

  it('saves a compact snapshot in the JSON export layout and reads it back', async () => {
    const { saveSnapshot, loadSnapshot, listSnapshots, snapshotsDir } = await import('../src/main/snapshots')
    const scanner = new Scanner()
    const complete = await scan(scanner)
    const info = await saveSnapshot(scanner, complete, OPTIONS, 1000)
    expect(info).toMatchObject({ rootPath: scanRoot, scannedAt: 1000, bytes: 150, folders: 4 })

    const [key] = await fs.readdir(snapshotsDir())
    expect((await fs.readdir(path.join(snapshotsDir(), key))).sort()).toEqual(['1000.json.gz', '1000.meta.json'])
    const body = JSON.parse(gunzipSync(await fs.readFile(path.join(snapshotsDir(), key, '1000.json.gz'))).toString())
    expect(body).toMatchObject({ format: 'diskgrove-snapshot', version: 1, rootPath: scanRoot, scan: { bytes: 150 } })
    expect(body.folders[0]).toEqual([-1, scanRoot, 150, 2])
    expect(body.folders).toHaveLength(4)

    const loaded = await loadSnapshot(info.id)
    expect(loaded.info).toEqual(info)
    expect(loaded.folders.get('keep')).toEqual({ size: 100, files: 1 })
    expect(loaded.folders.get('gone/inside')).toEqual({ size: 50, files: 1 })
    expect(await listSnapshots(scanRoot)).toEqual([info])
    expect(await listSnapshots(null)).toEqual([info])
  })

  it('keeps the newest five snapshots of a folder and drops folders left off the recent list', async () => {
    const { saveSnapshot, listSnapshots, pruneSnapshots, MAX_SNAPSHOTS_PER_ROOT } =
      await import('../src/main/snapshots')
    const scanner = new Scanner()
    const complete = await scan(scanner)
    for (let stamp = 1; stamp <= 7; stamp++) await saveSnapshot(scanner, complete, OPTIONS, stamp)
    const listed = await listSnapshots(scanRoot)
    expect(listed.map((s) => s.scannedAt)).toEqual([7, 6, 5, 4, 3])
    expect(listed).toHaveLength(MAX_SNAPSHOTS_PER_ROOT)

    await pruneSnapshots([scanRoot])
    expect(await listSnapshots(scanRoot)).toHaveLength(5)
    await pruneSnapshots([path.join(fixture, 'elsewhere')])
    expect(await listSnapshots(null)).toEqual([])
  })

  it('compares the current scan with a snapshot and refreshes after the scan changes', async () => {
    const { saveSnapshot, ScanComparer } = await import('../src/main/snapshots')
    const scanner = new Scanner()
    const comparer = new ScanComparer(scanner)
    const first = await saveSnapshot(scanner, await scan(scanner), OPTIONS, 1000)

    await fs.rm(path.join(scanRoot, 'gone'), { recursive: true })
    await fs.writeFile(path.join(scanRoot, 'keep', 'more.bin'), 'x'.repeat(30))
    await fs.mkdir(path.join(scanRoot, 'new', 'sub'), { recursive: true })
    await fs.writeFile(path.join(scanRoot, 'new', 'sub', 'c.bin'), 'x'.repeat(20))
    comparer.invalidate()
    await scan(scanner)
    comparer.invalidate()
    comparer.scanOptions = { ...OPTIONS, exclude: ['*.tmp'] }

    const result = await comparer.compare(first.id, null, 'all', 100)
    expect(result.root).toBe(scanRoot)
    expect(result.mode).toBe('all')
    expect(result.filter).toBe('all')
    expect(result.before).toEqual({ size: 150, files: 2 })
    expect(result.after).toEqual({ size: 150, files: 3 })
    expect(result.changes.map((c) => [c.path, c.parentPath, c.kind])).toEqual([
      [path.join(scanRoot, 'gone'), scanRoot, 'removed'],
      [path.join(scanRoot, 'keep'), scanRoot, 'grew'],
      [path.join(scanRoot, 'new'), scanRoot, 'added']
    ])
    expect(result.optionsChanged).toBe(true)

    const inner = await comparer.compare(first.id, path.join(scanRoot, 'new'), 'children', 100)
    expect(inner.before).toBeNull()
    expect(inner.changes.map((c) => [c.name, c.parentPath])).toEqual([['sub', path.join(scanRoot, 'new')]])
  })

  it('ignores exclude list ordering when checking whether scan options changed', async () => {
    const { saveSnapshot, ScanComparer } = await import('../src/main/snapshots')
    const scanner = new Scanner()
    const comparer = new ScanComparer(scanner)
    const first = await saveSnapshot(scanner, await scan(scanner), { ...OPTIONS, exclude: ['b', 'a'] }, 1000)
    comparer.scanOptions = { ...OPTIONS, exclude: ['a', 'b'] }
    const result = await comparer.compare(first.id, null, 'children', 100)
    expect(result.optionsChanged).toBe(false)
  })

  it('assigns strictly monotonic snapshot timestamps even on same-ms saves or clock rollback', async () => {
    const { saveSnapshot, nextSnapshotStamp, listSnapshots } = await import('../src/main/snapshots')
    const scanner = new Scanner()
    const complete = await scan(scanner)
    const first = await saveSnapshot(scanner, complete, OPTIONS, 5000)
    const nextStamp = await nextSnapshotStamp(scanRoot, 4000)
    expect(nextStamp).toBe(5001)
    const second = await saveSnapshot(scanner, complete, OPTIONS, nextStamp)
    expect(second.scannedAt).toBe(5001)
    expect((await listSnapshots(scanRoot)).map((s) => s.scannedAt)).toEqual([5001, first.scannedAt])
  })

  it.skipIf(process.platform !== 'win32')('matches Windows scan roots case-insensitively', async () => {
    const { saveSnapshot, listSnapshots, ScanComparer } = await import('../src/main/snapshots')
    const scanner = new Scanner()
    const complete = await scan(scanner)
    const saved = await saveSnapshot(scanner, complete, OPTIONS, 1000)
    const altCase = scanRoot.toUpperCase() === scanRoot ? scanRoot.toLowerCase() : scanRoot.toUpperCase()
    expect(await listSnapshots(altCase)).toEqual([saved])
    const comparer = new ScanComparer(scanner)
    const compared = await comparer.compare(saved.id, null, 'children', 10)
    expect(compared.snapshot.id).toBe(saved.id)
  })

  it('refuses snapshot ids that could reach outside the snapshots folder', async () => {
    const { ScanComparer } = await import('../src/main/snapshots')
    const scanner = new Scanner()
    await scan(scanner)
    const comparer = new ScanComparer(scanner)
    for (const id of ['../settings', '0123456789abcdef/../../x', '0123456789abcdef', 7]) {
      await expect(comparer.compare(id as string, null, 'children', 10)).rejects.toThrow('unsupported snapshot id')
    }
  })

  it('reports a damaged snapshot and hides one with an unusable meta file', async () => {
    const { saveSnapshot, loadSnapshot, listSnapshots, snapshotsDir } = await import('../src/main/snapshots')
    const scanner = new Scanner()
    const complete = await scan(scanner)
    const good = await saveSnapshot(scanner, complete, OPTIONS, 1000)
    const bad = await saveSnapshot(scanner, complete, OPTIONS, 2000)
    const dir = path.join(snapshotsDir(), good.id.split('/')[0])

    const body = JSON.parse(gunzipSync(await fs.readFile(path.join(dir, '2000.json.gz'))).toString())
    body.folders[1][0] = 5
    await fs.writeFile(path.join(dir, '2000.json.gz'), gzipSync(JSON.stringify(body)))
    await expect(loadSnapshot(bad.id)).rejects.toThrow('Invalid parent folder')

    body.folders[1][0] = 0
    body.folders[1][1] = '..'
    await fs.writeFile(path.join(dir, '2000.json.gz'), gzipSync(JSON.stringify(body)))
    await expect(loadSnapshot(bad.id)).rejects.toThrow('invalid folder')

    await fs.writeFile(path.join(dir, '2000.json.gz'), 'not gzip')
    await expect(loadSnapshot(bad.id)).rejects.toThrow('could not be read')

    await fs.writeFile(path.join(dir, '2000.meta.json'), '{"rootPath":"/somewhere/else"}')
    expect(await listSnapshots(scanRoot)).toEqual([good])
  })
})
