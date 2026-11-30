import { app } from 'electron'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import type { CompareFilter, CompareMode, ScanComparison, ScanComplete, SnapshotInfo } from '@shared/types'
import { compareFolders, folderKey, folderMap, folderPath, parentKey, type FolderMap } from './compare'
import { writeReport } from './export'
import type { FolderRow, Scanner } from './scanner'
import { asExcludeList, IpcArgumentError, type ScanOptions } from './validate'

// A snapshot is the JSON export's scan metadata with its nodes cut down to folder rows:
//   snapshots/<root key>/<scannedAt>.json.gz    {"format", "version", "rootPath", "scannedAt", "options",
//                                                "scan", "folders": [[parent row, name, size, files], ...]}
//   snapshots/<root key>/<scannedAt>.meta.json  the SnapshotInfo, written last, so listing never reads
//                                                the folders and a snapshot without one is incomplete.
// Rows name their parent by row number instead of repeating its path, which with gzip keeps a snapshot
// of a whole system drive to a few megabytes.

const FORMAT = 'diskgrove-snapshot'
const VERSION = 1
/** Snapshots kept for each scanned folder, newest first. */
export const MAX_SNAPSHOTS_PER_ROOT = 5
/** Largest snapshot accepted once decompressed, so a damaged file cannot exhaust memory. */
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024
const MAX_PATH_LENGTH = 32767

const ROOT_KEY = /^[0-9a-f]{16}$/
const STAMP = /^(\d{1,15})\.meta\.json$/
const SNAPSHOT_ID = /^([0-9a-f]{16})\/(\d{1,15})$/

const gunzipAsync = promisify(gunzip)

export function snapshotsDir(): string {
  return path.join(app.getPath('userData'), 'snapshots')
}

function foldRoot(root: string): string {
  return process.platform === 'win32' ? root.toLowerCase() : root
}

/** Whether two scan roots refer to the same folder (case-insensitive on Windows). */
export function sameRoot(a: string, b: string): boolean {
  return foldRoot(a) === foldRoot(b)
}

/** The folder name for a scan root's snapshots. Windows paths compare without case. */
export function rootKey(root: string): string {
  return createHash('sha256').update(foldRoot(root)).digest('hex').slice(0, 16)
}

/** The snapshot ID for a scan root and timestamp. */
export function snapshotId(root: string, scannedAt: number): string {
  return `${rootKey(root)}/${scannedAt}`
}

/** Strictly monotonic snapshot timestamp for `root`, preventing same-ms collisions and clock rollbacks. */
export async function nextSnapshotStamp(root: string, now = Date.now()): Promise<number> {
  const latest = (await stampsOf(rootKey(root)))[0]
  return latest !== undefined && now <= latest ? latest + 1 : now
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function intCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function isRootPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH_LENGTH && !value.includes('\0')
}

/** A meta file's contents, or null when it was edited into something unusable. */
function parseInfo(value: unknown, key: string, scannedAt: number): SnapshotInfo | null {
  if (!isRecord(value) || !isRootPath(value.rootPath) || rootKey(value.rootPath) !== key) return null
  if (value.scannedAt !== scannedAt) return null
  const bytes = count(value.bytes)
  const files = count(value.files)
  const folders = count(value.folders)
  if (bytes === null || files === null || folders === null) return null
  const options = isRecord(value.options) ? value.options : {}
  return {
    id: `${key}/${scannedAt}`,
    rootPath: value.rootPath,
    scannedAt,
    bytes,
    files,
    folders,
    options: {
      followLinks: options.followLinks === true,
      skipHidden: options.skipHidden === true,
      exclude: asExcludeList(options.exclude)
    }
  }
}

function files(key: string, scannedAt: number) {
  const dir = path.join(snapshotsDir(), key)
  return { dir, data: path.join(dir, `${scannedAt}.json.gz`), meta: path.join(dir, `${scannedAt}.meta.json`) }
}

/** Saves the finished scan in `scanner` and drops the oldest snapshots of its root beyond the limit. */
export async function saveSnapshot(
  scanner: Scanner,
  complete: ScanComplete,
  options: ScanOptions,
  scannedAt?: number
): Promise<SnapshotInfo> {
  const stamp = scannedAt ?? (await nextSnapshotStamp(complete.rootPath))
  const key = rootKey(complete.rootPath)
  const target = files(key, stamp)
  const info: SnapshotInfo = {
    id: `${key}/${stamp}`,
    rootPath: complete.rootPath,
    scannedAt: stamp,
    bytes: complete.bytes,
    files: complete.files,
    folders: complete.folders,
    options: { followLinks: options.followLinks, skipHidden: options.skipHidden, exclude: options.exclude }
  }
  function* lines() {
    const header = {
      format: FORMAT,
      version: VERSION,
      rootPath: complete.rootPath,
      scannedAt: stamp,
      options,
      scan: complete
    }
    yield JSON.stringify(header).slice(0, -1) + ',"folders":[\n'
    let first = true
    for (const row of scanner.folderRows()) {
      yield (first ? '' : ',\n') + JSON.stringify(row)
      first = false
    }
    yield '\n]}\n'
  }
  await fs.mkdir(target.dir, { recursive: true })
  await writeReport(target.data, lines(), true)
  await writeReport(target.meta, [JSON.stringify(info)])
  await pruneRoot(key)
  return info
}

async function stampsOf(key: string): Promise<number[]> {
  let names: string[]
  try {
    names = await fs.readdir(path.join(snapshotsDir(), key))
  } catch {
    return []
  }
  const stamps: number[] = []
  for (const name of names) {
    const match = STAMP.exec(name)
    if (match) stamps.push(Number(match[1]))
  }
  return stamps.sort((a, b) => b - a)
}

/** Keeps the newest snapshots of one root and removes the rest, along with any left half-written. */
async function pruneRoot(key: string): Promise<void> {
  const keep = new Set((await stampsOf(key)).slice(0, MAX_SNAPSHOTS_PER_ROOT).map(String))
  const dir = path.join(snapshotsDir(), key)
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    const stamp = /^(\d{1,15})\.(?:json\.gz|meta\.json)$/.exec(name)?.[1]
    if (stamp !== undefined && keep.has(stamp)) continue
    await fs.rm(path.join(dir, name), { force: true, recursive: true }).catch(() => undefined)
  }
}

/** Removes the snapshots of every root not in `roots`, such as folders that fell off the recent list. */
export async function pruneSnapshots(roots: readonly string[]): Promise<void> {
  const keep = new Set(roots.map(rootKey))
  let names: string[]
  try {
    names = await fs.readdir(snapshotsDir())
  } catch {
    return
  }
  for (const name of names) {
    if (!ROOT_KEY.test(name) || keep.has(name)) continue
    await fs.rm(path.join(snapshotsDir(), name), { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Snapshots of `root`, or of every root when null, newest first. */
export async function listSnapshots(root: string | null): Promise<SnapshotInfo[]> {
  let keys: string[]
  if (root !== null) keys = [rootKey(root)]
  else {
    try {
      keys = (await fs.readdir(snapshotsDir())).filter((name) => ROOT_KEY.test(name))
    } catch {
      return []
    }
  }
  const out: SnapshotInfo[] = []
  for (const key of keys) {
    for (const scannedAt of await stampsOf(key)) {
      try {
        const info = parseInfo(JSON.parse(await fs.readFile(files(key, scannedAt).meta, 'utf8')), key, scannedAt)
        if (info && (root === null || sameRoot(info.rootPath, root))) out.push(info)
      } catch {
        /* an unreadable meta file hides only that snapshot */
      }
    }
  }
  return out.sort((a, b) => b.scannedAt - a.scannedAt)
}

export function asSnapshotId(value: unknown): string {
  if (typeof value !== 'string' || !SNAPSHOT_ID.test(value)) throw new IpcArgumentError('unsupported snapshot id')
  return value
}

function* checkedRows(value: unknown): Generator<FolderRow> {
  if (!Array.isArray(value) || value.length === 0) throw new Error('The snapshot has no folders')
  for (let i = 0; i < value.length; i++) {
    const row: unknown = value[i]
    if (!Array.isArray(row) || row.length !== 4) throw new Error('The snapshot has an invalid folder')
    const [parent, name, size, files] = row as unknown[]
    const valid =
      typeof parent === 'number' &&
      typeof name === 'string' &&
      name.length > 0 &&
      !name.includes('\0') &&
      (i === 0 ||
        (!name.includes('/') &&
          name !== '.' &&
          name !== '..' &&
          (process.platform !== 'win32' || !name.includes('\\')))) &&
      count(size) !== null &&
      intCount(files) !== null
    if (!valid) throw new Error('The snapshot has an invalid folder')
    yield [parent, name, size as number, files as number]
  }
}

/** Reads a snapshot's folders, checking everything a hand-edited or damaged file could get wrong. */
export async function loadSnapshot(id: string): Promise<{ info: SnapshotInfo; folders: FolderMap }> {
  const [, key, stamp] = SNAPSHOT_ID.exec(asSnapshotId(id))!
  const scannedAt = Number(stamp)
  const target = files(key, scannedAt)
  let info: SnapshotInfo | null
  let body: unknown
  try {
    info = parseInfo(JSON.parse(await fs.readFile(target.meta, 'utf8')), key, scannedAt)
    const raw = await gunzipAsync(await fs.readFile(target.data), { maxOutputLength: MAX_SNAPSHOT_BYTES })
    body = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('That snapshot could not be read. Scan the folder again to save a new one.')
  }
  if (
    !info ||
    !isRecord(body) ||
    body.format !== FORMAT ||
    body.version !== VERSION ||
    body.rootPath !== info.rootPath ||
    body.scannedAt !== scannedAt
  ) {
    throw new Error('That snapshot is damaged or from a newer DiskGrove')
  }
  const folders = folderMap(checkedRows(body.folders))
  return { info, folders }
}

function sameOptions(a: SnapshotInfo['options'], b: SnapshotInfo['options']): boolean {
  if (a.followLinks !== b.followLinks || a.skipHidden !== b.skipHidden) return false
  const left = new Set(a.exclude)
  const right = new Set(b.exclude)
  if (left.size !== right.size) return false
  for (const pattern of left) if (!right.has(pattern)) return false
  return true
}

/**
 * Compares the current scan with saved snapshots. The folder maps of both sides are built once and
 * kept, so moving between folders in the Changes view only filters them again.
 */
export class ScanComparer {
  private baseline: Promise<{ info: SnapshotInfo; folders: FolderMap }> | null = null
  private baselineId: string | null = null
  private current: FolderMap | null = null
  /** Bumped whenever the scan changes, so a comparison that started before cannot keep a stale map. */
  private generation = 0
  /** The options the loaded scan ran with, set when it starts. */
  scanOptions: ScanOptions | null = null

  constructor(private readonly scanner: Scanner) {}

  /** Call when the scan changes: a new scan starting or ending, or items deleted from it. */
  invalidate(dropBaseline = false): void {
    this.generation++
    this.current = null
    if (dropBaseline) {
      this.baseline = null
      this.baselineId = null
    }
  }

  private load(id: string) {
    if (this.baselineId !== id || !this.baseline) {
      this.baselineId = id
      this.baseline = loadSnapshot(id)
      // A failed read is retried next time instead of being kept.
      this.baseline.catch(() => {
        if (this.baselineId === id) {
          this.baselineId = null
          this.baseline = null
        }
      })
    }
    return this.baseline
  }

  async compare(
    id: string,
    target: string | null,
    mode: CompareMode,
    limit: number,
    filter: CompareFilter = 'all'
  ): Promise<ScanComparison> {
    const notReady = () => new Error('Changes can be compared once the scan has finished')
    const generation = this.generation
    const root = this.scanner.getRootPath()
    if (!root || this.scanner.isRunning) throw notReady()
    const { info, folders: before } = await this.load(asSnapshotId(id))
    // Reading the snapshot gave a new scan or a deletion time to start.
    if (generation !== this.generation || this.scanner.isRunning) throw notReady()
    if (!sameRoot(info.rootPath, root)) throw new Error('That snapshot is of a different folder')
    this.current ??= folderMap(this.scanner.folderRows())
    const scope = folderKey(root, target ?? root)
    if (scope === null) throw new Error('That folder is not part of the current scan')
    const result = compareFolders(before, this.current, scope, mode, limit, filter)
    return {
      snapshot: info,
      root: folderPath(root, scope),
      mode,
      filter,
      before: result.before,
      after: result.after,
      directFiles: result.directFiles,
      changes: result.changes.map(({ key, ...change }) => ({
        path: folderPath(root, key),
        parentPath: folderPath(root, parentKey(key)),
        ...change
      })),
      counts: result.counts,
      optionsChanged: this.scanOptions !== null && !sameOptions(info.options, this.scanOptions)
    }
  }
}
