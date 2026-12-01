import type { CompareFilter, CompareMode, DeleteMode, FileGroup, SortDir, SortKey, SortSpec } from '@shared/types'
import path from 'node:path'

export type ReportFormat = 'csv' | 'json' | 'html'

export interface ScanOptions {
  followLinks: boolean
  skipHidden: boolean
  /** Names, `*`/`?` patterns and absolute paths to leave out of the scan. */
  exclude: string[]
}

const MAX_PATH_LENGTH = 32767
const MAX_QUERY_LENGTH = 256
const MAX_DELETE_BATCH = 10000
const MAX_EXCLUDES = 200

const SORT_KEYS: ReadonlySet<string> = new Set<SortKey>([
  'name',
  'size',
  'allocated',
  'files',
  'folders',
  'mtime',
  'percent'
])
const SORT_DIRS: ReadonlySet<string> = new Set<SortDir>(['asc', 'desc'])
const FORMATS: ReadonlySet<string> = new Set<ReportFormat>(['csv', 'json', 'html'])
const DELETE_MODES: ReadonlySet<string> = new Set<DeleteMode>(['trash', 'permanent'])

export class IpcArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IpcArgumentError'
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function asPath(value: unknown, name = 'path'): string {
  if (typeof value !== 'string' || value.length === 0) throw new IpcArgumentError(`${name} must be a non-empty string`)
  if (value.length > MAX_PATH_LENGTH) throw new IpcArgumentError(`${name} is too long`)
  if (value.includes('\0')) throw new IpcArgumentError(`${name} contains a NUL character`)
  if (!path.isAbsolute(value)) throw new IpcArgumentError(`${name} must be an absolute path`)
  return value
}

export function asOptionalPath(value: unknown, name = 'path'): string | null {
  return value === null || value === undefined ? null : asPath(value, name)
}

export function asPathList(value: unknown, name = 'paths'): string[] {
  if (!Array.isArray(value)) throw new IpcArgumentError(`${name} must be an array`)
  if (value.length === 0 || value.length > MAX_DELETE_BATCH) throw new IpcArgumentError(`${name} has an invalid length`)
  return value.map((item, i) => asPath(item, `${name}[${i}]`))
}

export function asDeleteMode(value: unknown): DeleteMode {
  if (typeof value !== 'string' || !DELETE_MODES.has(value)) throw new IpcArgumentError('unsupported delete mode')
  return value as DeleteMode
}

export function asInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

export function asNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

export function asQuery(value: unknown): string {
  if (typeof value !== 'string') throw new IpcArgumentError('query must be a string')
  return value.slice(0, MAX_QUERY_LENGTH)
}

export function asFileGroup(value: unknown): FileGroup {
  const v = asRecord(value)
  if (v.by === 'ext' && typeof v.ext === 'string') return { by: 'ext', ext: v.ext.slice(0, MAX_QUERY_LENGTH) }
  if (v.by === 'age' && typeof v.id === 'string') return { by: 'age', id: v.id.slice(0, MAX_QUERY_LENGTH) }
  throw new IpcArgumentError('unsupported file group')
}

export function asSort(value: unknown): SortSpec {
  const v = asRecord(value)
  return {
    key: typeof v.key === 'string' && SORT_KEYS.has(v.key) ? (v.key as SortKey) : 'size',
    dir: typeof v.dir === 'string' && SORT_DIRS.has(v.dir) ? (v.dir as SortDir) : 'desc'
  }
}

/**
 * The exclusion list, trimmed, without blanks or repeats. Unusable entries are dropped rather than
 * rejected, since the list also comes back from a settings file that may have been edited by hand.
 */
export function asExcludeList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const pattern = item.trim()
    if (!pattern || pattern.length > MAX_PATH_LENGTH || pattern.includes('\0') || out.includes(pattern)) continue
    out.push(pattern)
    if (out.length === MAX_EXCLUDES) break
  }
  return out
}

export function asScanOptions(value: unknown): ScanOptions {
  const v = asRecord(value)
  return { followLinks: v.followLinks === true, skipHidden: v.skipHidden === true, exclude: asExcludeList(v.exclude) }
}

/** An installed app's ID as the app list reports it. */
export function asAppId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{16}$/.test(value)) throw new IpcArgumentError('unsupported app id')
  return value
}

const MAX_CLEANUP_BATCH = 200

/** A cleanup suggestion's ID as the cleanup list reports it. */
export function asCleanupId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{16}$/.test(value)) throw new IpcArgumentError('unsupported cleanup id')
  return value
}

export function asCleanupIdList(value: unknown): string[] {
  if (!Array.isArray(value)) throw new IpcArgumentError('cleanup ids must be an array')
  if (value.length === 0 || value.length > MAX_CLEANUP_BATCH) {
    throw new IpcArgumentError('cleanup ids has an invalid length')
  }
  return value.map((item) => asCleanupId(item))
}

export function asFormat(value: unknown): ReportFormat {
  if (typeof value !== 'string' || !FORMATS.has(value)) throw new IpcArgumentError('unsupported report format')
  return value as ReportFormat
}

export function asCompareMode(value: unknown): CompareMode {
  if (value !== 'children' && value !== 'all') throw new IpcArgumentError('unsupported compare mode')
  return value
}

const COMPARE_FILTERS: ReadonlySet<string> = new Set<CompareFilter>(['all', 'grew', 'shrank', 'added', 'removed'])

export function asCompareFilter(value: unknown): CompareFilter {
  if (value === undefined || value === null) return 'all'
  if (typeof value !== 'string' || !COMPARE_FILTERS.has(value)) throw new IpcArgumentError('unsupported compare filter')
  return value as CompareFilter
}
