import type { BigIntStats } from 'node:fs'
import path from 'node:path'
import { fs } from './real-fs'

export interface PathIdentity {
  path: string
  stats: FileIdentity
}

/**
 * What tells one item from another. `ino` is a bigint because Windows file IDs use all 64 bits: as
 * numbers they are rounded above 2^53, and different files in one folder often get the same one.
 */
export interface FileIdentity {
  dev: number
  ino: bigint
  birthtimeMs: number
  mode: number
  size: number
  mtimeMs: number
}

/** A bigint stat time in milliseconds. `mtimeMs` and the like drop the fraction in bigint stats. */
export function statMs(ns: bigint): number {
  return Number(ns) / 1e6
}

/**
 * How closely an item must still match the scan before an action touches it.
 * - read: previews and reveal. The same objects must still sit at every path, but a file may have
 *   new contents and links the scan followed may still be links. Reading changes nothing, and
 *   preview.ts refuses FIFOs and devices on its own.
 * - act: open and hash. The item and every folder above it must be exactly as scanned, with no links.
 * - delete: like act, but the item itself may be a link, since only the link is removed.
 */
export type ItemCheck = 'read' | 'act' | 'delete'

const S_IFMT = 0o170000
const S_IFDIR = 0o040000

/** Takes only bigint stats, as the file ID in regular ones is already rounded. */
export function fileIdentity(stats: BigIntStats): FileIdentity {
  return {
    dev: Number(stats.dev),
    ino: stats.ino,
    birthtimeMs: statMs(stats.birthtimeNs),
    mode: Number(stats.mode),
    size: Number(stats.size),
    mtimeMs: statMs(stats.mtimeNs)
  }
}

export async function ancestorIdentities(target: string): Promise<PathIdentity[]> {
  const identities: PathIdentity[] = []
  let current = path.dirname(target)
  while (true) {
    identities.push({ path: current, stats: fileIdentity(await fs.lstat(current, { bigint: true })) })
    const parent = path.dirname(current)
    if (parent === current) return identities
    current = parent
  }
}

// Birth time is left out: Linux without statx reports ctime there, which moves with every rename.
function sameObject(before: FileIdentity, after: FileIdentity): boolean {
  return before.dev === after.dev && before.ino === after.ino && (before.mode & S_IFMT) === (after.mode & S_IFMT)
}

export function sameEntry(before: FileIdentity, after: FileIdentity): boolean {
  return (
    sameObject(before, after) &&
    before.birthtimeMs === after.birthtimeMs &&
    before.mode === after.mode &&
    ((before.mode & S_IFMT) === S_IFDIR || (before.size === after.size && before.mtimeMs === after.mtimeMs))
  )
}

/** Where an item's identity was recorded, so an error can say how to update it. */
export type IdentitySource = 'scan' | 'list'

const UPDATE_STEP: Record<IdentitySource, string> = { scan: 'Rescan', list: 'Refresh the list' }

function stale(target: string, leaf: boolean, problem: string, source: IdentitySource): Error {
  const name = path.basename(target) || target
  const subject = leaf ? `“${name}”` : `The folder “${name}” above this item`
  return new Error(`${subject} ${problem}. ${UPDATE_STEP[source]} before continuing.`)
}

// Check ancestors too: lstat of the leaf alone follows a replaced parent junction.
// These checks reduce stale-path mistakes but are not an atomic filesystem operation.
export async function assertUnchanged(
  identities: PathIdentity[],
  check: ItemCheck,
  source: IdentitySource = 'scan'
): Promise<void> {
  const since = source === 'scan' ? 'after the scan' : 'after it was listed'
  for (let i = identities.length - 1; i >= 0; i--) {
    const { path: target, stats: before } = identities[i]
    const leaf = i === 0
    let stats: BigIntStats
    try {
      stats = await fs.lstat(target, { bigint: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') throw stale(target, leaf, 'no longer exists', source)
      throw error
    }
    const current = fileIdentity(stats)
    if (!sameObject(before, current)) throw stale(target, leaf, `was replaced ${since}`, source)
    if (check === 'read') continue
    if (stats.isSymbolicLink() && !(leaf && check === 'delete')) throw stale(target, leaf, 'is a symbolic link', source)
    if (!sameEntry(before, current)) throw stale(target, leaf, `changed ${since}`, source)
  }
}
