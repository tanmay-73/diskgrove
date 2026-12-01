import { shell } from 'electron'
import { createHash } from 'node:crypto'
import os from 'node:os'
import type { CleanupProgress, CleanupResult, CleanupSuggestion, DeleteFailure, DeleteResult } from '@shared/types'
import type { CleanupRule } from './cleanup-common'
import { discoverLinuxCleanup } from './cleanup-linux'
import { discoverMacCleanup } from './cleanup-macos'
import { discoverWindowsCleanup } from './cleanup-windows'
import { forEachConcurrent } from './concurrency'
import { measureFolder, nativePath, type Usage } from './disk-usage'
import { ancestorIdentities, assertUnchanged, fileIdentity, type PathIdentity } from './file-safety'
import { fs } from './real-fs'

export type { CleanupRule }

export function discoverCleanupRules(): Promise<CleanupRule[]> {
  if (process.platform === 'win32') return discoverWindowsCleanup()
  if (process.platform === 'darwin') return discoverMacCleanup(os.homedir())
  return discoverLinuxCleanup(os.homedir())
}

const PROGRESS_MS = 250
const MEASURE_CONCURRENCY = 3

function folderKey(p: string): string {
  return process.platform === 'linux' ? p : p.toLowerCase()
}

function suggestionId(rule: CleanupRule): string {
  return createHash('sha256')
    .update([rule.ruleId, rule.category, ...rule.paths].join('\0'))
    .digest('hex')
    .slice(0, 16)
}

function listed(rule: CleanupRule): CleanupSuggestion {
  return {
    id: suggestionId(rule),
    name: rule.name,
    category: rule.category,
    description: rule.description,
    location: rule.location ?? rule.paths[0],
    targetCount: rule.paths.length,
    canTrash: rule.canTrash,
    movable: false,
    hint: rule.hint,
    size: null,
    allocated: null,
    files: null,
    sizeKind: 'pending',
    partial: false
  }
}

function bySize(a: CleanupSuggestion, b: CleanupSuggestion): number {
  return (b.size ?? -1) - (a.size ?? -1) || a.name.localeCompare(b.name)
}

/** Drops measured suggestions that hold 0 bytes and had no unreadable entries. */
function keepSuggestion(item: CleanupSuggestion): boolean {
  if (item.sizeKind !== 'measured') return true
  return (item.size ?? 0) > 0 || item.partial
}

interface TargetRecord {
  path: string
  identities: PathIdentity[]
}

interface StoredRule {
  rule: CleanupRule
  suggestion: CleanupSuggestion
  targets: TargetRecord[]
}

interface PreparedTrashItem {
  id: string
  targets: TargetRecord[]
}

interface PreparedTrash {
  paths: string[]
  items: PreparedTrashItem[]
}

/** Captures the directory identity and ancestor chain of a target before it can be trashed. */
async function captureIdentity(target: string): Promise<PathIdentity[] | null> {
  try {
    const native = nativePath(target)
    const stats = await fs.lstat(native, { bigint: true })
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null
    const ancestors = await ancestorIdentities(target)
    return [{ path: native, stats: fileIdentity(stats) }, ...ancestors]
  } catch {
    return null
  }
}

/**
 * Discovers OS cleanup suggestions and measures them, one run at a time.
 * Listing and trashing cannot overlap. Only locations found in the latest list may be revealed or
 * moved to Trash, and trashing snapshots the exact folders and identities before confirmation so a
 * refresh or race can never change what is moved.
 */
export class CleanupCatalog {
  onProgress: ((p: CleanupProgress) => void) | null = null
  private result: CleanupResult | null = null
  private running: Promise<CleanupResult> | null = null
  private activeRun: { cancelled: boolean } | null = null
  /** Sends the current progress of the run being measured, for a view that joins it. */
  private sendProgress: (() => void) | null = null
  private trashing = false
  private records = new Map<string, StoredRule>()
  /** The Trash / Recycle Bin rules found last, kept even while it is empty and has no row. */
  private trashRules: CleanupRule[] = []

  constructor(private readonly discover: () => Promise<CleanupRule[]> = discoverCleanupRules) {}

  list(refresh: boolean): Promise<CleanupResult> {
    if (this.running) {
      // The next update may be minutes away when only a large folder is left.
      this.sendProgress?.()
      return this.running
    }
    // The last list stays readable while items are moved, so returning to the view never fails.
    if (this.result && !refresh) return Promise.resolve(this.result)
    if (this.trashing) return Promise.reject(new Error('Wait for cleanup to finish before refreshing'))
    const run = { cancelled: false }
    this.activeRun = run
    this.running = this.collect(run).finally(() => {
      this.running = null
      this.sendProgress = null
      if (this.activeRun === run) this.activeRun = null
    })
    return this.running
  }

  cancel(): void {
    if (this.activeRun) this.activeRun.cancelled = true
  }

  /** The folder to show for a suggestion in the latest list. Only these may be revealed. */
  locationOf(id: string): string | null {
    return this.records.get(id)?.suggestion.location ?? null
  }

  /** Whether a suggestion is shown as the Windows Recycle Bin instead of as a folder. */
  isRecycleBin(id: string): boolean {
    return this.records.get(id)?.rule.reveal === 'recycle-bin'
  }

  /**
   * Snapshots the exact folders and identities for `ids`, confirms via `confirm(paths)`, and moves
   * only those snapshotted folders to Trash / Recycle Bin after rechecking their identities.
   * Refuses to overlap with listing/measuring or another trash operation.
   */
  async trash(ids: readonly string[], confirm: (paths: string[]) => Promise<boolean>): Promise<DeleteResult> {
    if (this.running) {
      throw new Error('Wait for cleanup suggestions to finish measuring before moving items to Trash')
    }
    if (this.trashing) {
      throw new Error('Wait for the current cleanup action to finish')
    }

    const prepared = this.snapshotTargets(ids)
    this.trashing = true
    try {
      if (!(await confirm(prepared.paths))) {
        return { mode: 'trash', deleted: [], failed: [] }
      }
      return await this.executePreparedTrash(prepared)
    } finally {
      this.trashing = false
    }
  }

  /** Snapshots the exact folders and captured identities for `ids` before confirmation opens. */
  private snapshotTargets(ids: readonly string[]): PreparedTrash {
    const paths: string[] = []
    const items: PreparedTrashItem[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      const record = this.records.get(id)
      if (!record) throw new Error('That cleanup suggestion is no longer in the list. Refresh and try again.')
      if (!record.suggestion.canTrash) {
        throw new Error(`“${record.suggestion.name}” can only be revealed, not moved to Trash.`)
      }
      if (!record.suggestion.movable || !record.targets.length) {
        throw new Error(`“${record.suggestion.name}” has no folders ready to move to Trash. Refresh the list.`)
      }
      const uniqueTargets: TargetRecord[] = []
      for (const target of record.targets) {
        const key = folderKey(target.path)
        if (!seen.has(key)) {
          seen.add(key)
          paths.push(target.path)
          uniqueTargets.push({ path: target.path, identities: [...target.identities] })
        }
      }
      if (uniqueTargets.length) items.push({ id, targets: uniqueTargets })
    }
    return { paths, items }
  }

  /** Moves only the snapshotted folders from `prepared`, rechecking each folder's identity first. */
  private async executePreparedTrash(prepared: PreparedTrash): Promise<DeleteResult> {
    const deleted: string[] = []
    const failed: DeleteFailure[] = []

    for (const item of prepared.items) {
      const remaining: TargetRecord[] = []
      for (const target of item.targets) {
        try {
          await assertUnchanged(target.identities, 'act', 'list')
          await shell.trashItem(target.path)
          deleted.push(target.path)
        } catch (err) {
          remaining.push(target)
          failed.push({ path: target.path, error: err instanceof Error ? err.message : String(err) })
        }
      }

      const record = this.records.get(item.id)
      if (!record) continue
      if (remaining.length === 0) {
        this.records.delete(item.id)
      } else {
        const updatedRule: CleanupRule = {
          ...record.rule,
          paths: remaining.map((t) => t.path),
          location: remaining[0].path
        }
        // Re-measuring uses a fresh never-cancelled predicate so a prior Stop cannot freeze the row.
        const remeasured = await this.measure(
          updatedRule,
          { ...listed(updatedRule), id: item.id },
          new Map(),
          () => false
        )
        if (remeasured && keepSuggestion(remeasured.suggestion)) {
          this.records.set(item.id, remeasured)
        } else {
          this.records.delete(item.id)
        }
      }
    }

    if (deleted.length > 0) await this.remeasureTrash()

    const suggestions = [...this.records.values()].map((r) => r.suggestion).sort(bySize)
    if (this.result) {
      this.result = { suggestions, cancelled: this.result.cancelled }
      this.onProgress?.({
        phase: 'done',
        measured: suggestions.length,
        total: suggestions.length,
        ...this.result
      })
    }

    return { mode: 'trash', deleted, failed }
  }

  /**
   * Measures Trash / Recycle Bin again after a move, since what was moved still takes space there.
   * Looks for its folders again because the system creates them when something is first moved.
   */
  private async remeasureTrash(): Promise<void> {
    try {
      const found = (await this.discover()).filter((rule) => rule.category === 'trash' && rule.paths.length > 0)
      if (found.length > 0) this.trashRules = found
    } catch {
      // The move itself worked, so the folders found last are measured instead.
    }
    for (const [id, record] of this.records) {
      if (record.rule.category === 'trash') this.records.delete(id)
    }
    for (const rule of this.trashRules) {
      const measured = await this.measure(rule, listed(rule), new Map(), () => false)
      if (measured && keepSuggestion(measured.suggestion)) this.records.set(measured.suggestion.id, measured)
    }
  }

  private async collect(run: { cancelled: boolean }): Promise<CleanupResult> {
    const stopped = () => run.cancelled
    this.onProgress?.({ phase: 'listing', measured: 0, total: 0, suggestions: [], cancelled: false })
    const rules: CleanupRule[] = []
    const items: Array<StoredRule | null> = []
    const ids = new Set<string>()
    for (const rule of await this.discover()) {
      if (!rule.paths.length) continue
      const item = listed(rule)
      if (ids.has(item.id)) continue
      ids.add(item.id)
      rules.push(rule)
      items.push({ rule, suggestion: item, targets: [] })
    }

    this.trashRules = rules.filter((rule) => rule.category === 'trash')

    const syncRecords = () => {
      const active = items.filter((entry): entry is StoredRule => entry !== null && keepSuggestion(entry.suggestion))
      this.records = new Map(active.map((entry) => [entry.suggestion.id, entry]))
      return active.map((entry) => entry.suggestion).sort(bySize)
    }

    let measured = 0
    let sentAt = 0
    let timer: NodeJS.Timeout | null = null
    const clearTimer = () => {
      if (timer) clearTimeout(timer)
      timer = null
    }
    const send = (force: boolean) => {
      const wait = sentAt + PROGRESS_MS - Date.now()
      if (!force && wait > 0) {
        // Sent later instead of dropped, as the next folder to finish may take minutes.
        timer ??= setTimeout(() => send(true), wait)
        return
      }
      clearTimer()
      sentAt = Date.now()
      const list = syncRecords()
      this.onProgress?.({ phase: 'measuring', measured, total: rules.length, suggestions: list, cancelled: false })
    }
    send(true)
    this.sendProgress = () => send(true)

    const folders = new Map<string, Promise<Usage | null>>()
    await forEachConcurrent(
      rules.map((rule, i) => ({ rule, i })),
      MEASURE_CONCURRENCY,
      async ({ rule, i }) => {
        if (stopped()) return
        const current = items[i]
        if (!current) return
        const updated = await this.measure(rule, current.suggestion, folders, stopped)
        items[i] = updated
        if (!updated || updated.suggestion.sizeKind !== 'pending') measured++
        send(false)
      }
    ).finally(clearTimer)

    const cancelled = run.cancelled
    for (let i = 0; i < items.length; i++) {
      const entry = items[i]
      if (entry && entry.suggestion.sizeKind === 'pending') {
        entry.suggestion = {
          ...entry.suggestion,
          movable: false,
          size: null,
          allocated: null,
          files: null,
          sizeKind: 'unknown'
        }
      }
    }

    const list = syncRecords()
    this.result = { suggestions: list, cancelled }
    this.onProgress?.({ phase: 'done', measured, total: rules.length, ...this.result })
    return this.result
  }

  private async measure(
    rule: CleanupRule,
    suggestion: CleanupSuggestion,
    folders: Map<string, Promise<Usage | null>>,
    stopped: () => boolean
  ): Promise<StoredRule | null> {
    let bytes = 0
    let allocated = 0
    let files = 0
    let partial = false
    let foundAny = false
    let largest: string | null = null
    let largestBytes = 0
    const targets: TargetRecord[] = []
    const sameDevice = rule.category === 'temp'
    const ignoreRootFiles = rule.ignoreRootFiles ?? []

    for (const dir of rule.paths) {
      if (stopped()) return { rule, suggestion, targets: [] }
      const identity = rule.canTrash ? await captureIdentity(dir) : null
      if (rule.canTrash && !identity) continue

      const key = [sameDevice, ...ignoreRootFiles, folderKey(dir)].join('\0')
      let walk = folders.get(key)
      if (!walk) {
        walk = measureFolder(dir, stopped, { sameDevice, ignoreRootFiles })
        folders.set(key, walk)
      }
      let usage: Usage | null
      try {
        usage = await walk
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') continue
        partial = true
        foundAny = true
        continue
      }
      if (!usage) return { rule, suggestion, targets: [] }
      foundAny = true
      bytes += usage.bytes
      allocated += usage.allocated
      files += usage.files
      if (usage.partial) partial = true
      if (usage.bytes > largestBytes) {
        largest = dir
        largestBytes = usage.bytes
      }
      if (identity && (usage.bytes > 0 || usage.partial)) {
        targets.push({ path: dir, identities: identity })
      }
    }

    if (!foundAny) return null
    // Reveal and Scan open one folder: the one holding most of the space.
    const location = largest ?? targets[0]?.path ?? rule.location ?? rule.paths[0]
    const movable = rule.canTrash && targets.length > 0
    return {
      rule,
      targets,
      suggestion: {
        ...suggestion,
        location,
        targetCount: movable ? targets.length : rule.paths.length,
        movable,
        size: bytes,
        allocated,
        files,
        sizeKind: 'measured',
        partial
      }
    }
  }
}
