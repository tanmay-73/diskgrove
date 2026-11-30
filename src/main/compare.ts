import path from 'node:path'
import type { ChangeKind, CompareFilter, CompareMode, FolderChange } from '@shared/types'
import type { FolderRow } from './scanner'
import { joinPath } from './scan-tree'
import { TopK } from './top-k'

export interface FolderTotals {
  size: number
  files: number
}

/**
 * Folders by their path below the scan root, names joined with `/` (which no file name contains),
 * the root itself as ''. Keys do not depend on the platform's separator, so two scans of the same
 * root always agree on them.
 */
export type FolderMap = Map<string, FolderTotals>

/** Builds the map from rows in `Scanner.folderRows` order. Throws on a row that names no earlier parent. */
export function folderMap(rows: Iterable<FolderRow>): FolderMap {
  const keys: string[] = []
  const map: FolderMap = new Map()
  for (const [parent, name, size, files] of rows) {
    let key: string
    if (keys.length === 0) {
      if (parent !== -1) throw new Error('The first folder must be the scan root')
      key = ''
    } else {
      if (!Number.isInteger(parent) || parent < 0 || parent >= keys.length) throw new Error('Invalid parent folder')
      key = keys[parent] === '' ? name : `${keys[parent]}/${name}`
    }
    keys.push(key)
    map.set(key, { size, files })
  }
  return map
}

export function parentKey(key: string): string {
  const index = key.lastIndexOf('/')
  return index === -1 ? '' : key.slice(0, index)
}

function nameOf(key: string): string {
  return key.slice(key.lastIndexOf('/') + 1)
}

/** The map key of `target` below `root`, or null when it lies outside it. */
export function folderKey(root: string, target: string): string | null {
  if (target === root) return ''
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  if (!target.startsWith(prefix)) return null
  return target
    .slice(prefix.length)
    .split(path.sep)
    .filter((segment) => segment !== '')
    .join('/')
}

/** The full path of the folder at `key` below `root`. */
export function folderPath(root: string, key: string): string {
  if (key === '') return root
  return key.split('/').reduce(joinPath, root)
}

type ChangeEntry = Omit<FolderChange, 'path' | 'parentPath'> & { key: string }

export interface FolderComparison {
  before: FolderTotals | null
  after: FolderTotals
  directFiles: {
    before: FolderTotals | null
    after: FolderTotals
  }
  changes: ChangeEntry[]
  counts: Record<ChangeKind, number>
}

function delta(change: { sizeBefore: number; sizeAfter: number }): number {
  return Math.abs(change.sizeAfter - change.sizeBefore)
}

function compareChanges(a: ChangeEntry, b: ChangeEntry): number {
  return (
    delta(b) - delta(a) ||
    Math.abs(b.filesAfter - b.filesBefore) - Math.abs(a.filesAfter - a.filesBefore) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )
}

/**
 * How the folders below `scope` changed from `before` to `after`, the largest size changes first.
 * Existing folders whose size is the same are left out, even when their file count changed; new
 * and removed folders are always listed (in `all` mode only where they start, not again for each
 * folder inside them). `counts` always includes every kind, even when `filter` narrows `changes`.
 */
export function compareFolders(
  before: FolderMap,
  after: FolderMap,
  scope: string,
  mode: CompareMode,
  limit: number,
  filter: CompareFilter = 'all'
): FolderComparison {
  const now = after.get(scope)
  if (!now) throw new Error('That folder is not part of the current scan')
  const prev = before.get(scope) ?? null
  const counts: Record<ChangeKind, number> = { grew: 0, shrank: 0, added: 0, removed: 0 }
  const best = new TopK<ChangeEntry>(limit, compareChanges)
  const prefix = scope === '' ? '' : `${scope}/`
  const isChild = (key: string) => key !== '' && parentKey(key) === scope
  const inScope = (key: string) => (mode === 'children' ? isChild(key) : key !== scope && key.startsWith(prefix))

  let childAfterSize = 0
  let childAfterFiles = 0
  for (const [key, totals] of after) {
    if (isChild(key)) {
      childAfterSize += totals.size
      childAfterFiles += totals.files
    }
    if (!inScope(key)) continue
    const old = before.get(key)
    let kind: ChangeKind
    if (old) {
      if (old.size === totals.size) continue
      kind = totals.size > old.size ? 'grew' : 'shrank'
    } else {
      if (mode === 'all' && parentKey(key) !== scope && !before.has(parentKey(key))) continue
      kind = 'added'
    }
    counts[kind]++
    if (filter === 'all' || filter === kind) {
      best.push({
        key,
        name: nameOf(key),
        kind,
        sizeBefore: old?.size ?? 0,
        filesBefore: old?.files ?? 0,
        sizeAfter: totals.size,
        filesAfter: totals.files
      })
    }
  }

  let childBeforeSize = 0
  let childBeforeFiles = 0
  for (const [key, totals] of before) {
    if (prev && isChild(key)) {
      childBeforeSize += totals.size
      childBeforeFiles += totals.files
    }
    if (after.has(key) || !inScope(key)) continue
    if (mode === 'all' && parentKey(key) !== scope && !after.has(parentKey(key))) continue
    counts.removed++
    if (filter === 'all' || filter === 'removed') {
      best.push({
        key,
        name: nameOf(key),
        kind: 'removed',
        sizeBefore: totals.size,
        filesBefore: totals.files,
        sizeAfter: 0,
        filesAfter: 0
      })
    }
  }

  return {
    before: prev,
    after: now,
    directFiles: {
      before: prev
        ? { size: Math.max(0, prev.size - childBeforeSize), files: Math.max(0, prev.files - childBeforeFiles) }
        : null,
      after: { size: Math.max(0, now.size - childAfterSize), files: Math.max(0, now.files - childAfterFiles) }
    },
    changes: best.sorted(),
    counts
  }
}
