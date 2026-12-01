import nodePath from 'node:path'
import { isWithin } from '@shared/paths'
import type { CleanupCategory } from '@shared/types'
import { steamLibraryFolders } from './apps-games'
import { forEachConcurrent } from './concurrency'
import { displayPath, nativePath } from './disk-usage'
import { fs } from './real-fs'

export type PathApi = typeof nodePath.posix

/** A candidate cleanup rule before checking which of its folders exist on disk. */
export interface CleanupRule {
  /** Stable identifier key for this rule (combined with resolved paths for the suggestion ID). */
  ruleId: string
  name: string
  category: CleanupCategory
  description: string
  /** Folders covered by this rule. */
  paths: string[]
  /** Folder shown until measuring finds the largest of `paths`, when different from `paths[0]`. */
  location?: string
  /** Shows the Windows Recycle Bin instead of a folder, which Explorer keeps hidden. */
  reveal?: 'recycle-bin'
  /** Lowercase names of files directly inside each folder that are not counted. */
  ignoreRootFiles?: readonly string[]
  /** Whether moving `paths` to Trash / Recycle Bin is allowed after confirmation. */
  canTrash: boolean
  /** Guidance shown alongside the suggestion. */
  hint: string
}

/**
 * Deduplicates `paths` (preserving input order) and removes any path that lies inside another path
 * in the same list, so nothing is measured or trashed twice.
 */
export function dedupePaths(paths: readonly string[], p: PathApi, ignoreCase: boolean): string[] {
  const keyOf = (value: string) => {
    const norm = p.normalize(value)
    const trimmed = p.parse(norm).root === norm ? norm : norm.replace(/[\\/]+$/, '')
    return ignoreCase ? trimmed.toLowerCase() : trimmed
  }
  const unique = new Map<string, string>()
  for (const raw of paths) {
    if (!raw || raw.includes('\0') || !p.isAbsolute(raw)) continue
    const norm = p.normalize(raw)
    const trimmed = p.parse(norm).root === norm ? norm : norm.replace(/[\\/]+$/, '')
    const key = keyOf(trimmed)
    if (!unique.has(key)) unique.set(key, trimmed)
  }
  const entries = [...unique.entries()]
  const byLength = [...entries].sort((a, b) => a[0].length - b[0].length)
  const kept = new Set<string>()
  for (const [key] of byLength) {
    if ([...kept].some((outer) => isWithin(outer, key))) continue
    kept.add(key)
  }
  return entries.filter(([key]) => kept.has(key)).map(([, original]) => original)
}

/**
 * Checks that `target` is safe to move to Trash: absolute, not a drive/volume root, not equal to or
 * containing any protected folder (such as home, AppData or Library/Caches), and not inside a
 * protected system directory (such as Windows, Program Files or /usr).
 */
export function isSafeTrashTarget(
  target: string,
  protectedRoots: readonly string[],
  forbiddenAncestors: readonly string[],
  p: PathApi,
  ignoreCase: boolean
): boolean {
  if (!target || target.includes('\0') || !p.isAbsolute(target)) return false
  const norm = p.normalize(target)
  const trimmed = p.parse(norm).root === norm ? norm : norm.replace(/[\\/]+$/, '')
  if (p.parse(trimmed).root === trimmed) return false
  const fold = (value: string) => {
    const n = p.normalize(value)
    const t = p.parse(n).root === n ? n : n.replace(/[\\/]+$/, '')
    return ignoreCase ? t.toLowerCase() : t
  }
  const foldedTarget = fold(trimmed)
  for (const root of protectedRoots) {
    if (!root || !p.isAbsolute(root)) continue
    const foldedRoot = fold(root)
    // Reject the protected folder itself or any ancestor of it (e.g. C:\Users\Ada or C:\Users).
    if (foldedTarget === foldedRoot || isWithin(foldedTarget, foldedRoot)) return false
  }
  for (const systemDir of forbiddenAncestors) {
    if (!systemDir || !p.isAbsolute(systemDir)) continue
    const foldedSys = fold(systemDir)
    if (foldedTarget === foldedSys || isWithin(foldedSys, foldedTarget)) return false
  }
  return true
}

/**
 * Resolves `candidate` to its canonical real path if it exists as a real directory (never a
 * symbolic link or junction). Always expands Windows 8.3 short names (e.g. `LONGUS~1`) and
 * symlinked ancestors (e.g. `/var` -> `/private/var`), while still rejecting symlink/junction
 * targets.
 */
export async function resolveExistingDir(
  candidate: string,
  p: PathApi = nodePath,
  allowUnresolvedOnPermError = false
): Promise<string | null> {
  if (!candidate || candidate.includes('\0') || !p.isAbsolute(candidate)) return null
  const normalized = displayPath(p.normalize(candidate))
  const trimmed = p.parse(normalized).root === normalized ? normalized : normalized.replace(/[\\/]+$/, '')
  let stats
  try {
    stats = await fs.lstat(nativePath(trimmed))
  } catch {
    return null
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) return null

  try {
    const real = displayPath(await fs.realpath(nativePath(trimmed)))
    const recheck = await fs.lstat(nativePath(real))
    if (recheck.isSymbolicLink() || !recheck.isDirectory()) return null
    return p.parse(real).root === real ? real : real.replace(/[\\/]+$/, '')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (allowUnresolvedOnPermError && (code === 'EACCES' || code === 'EPERM')) return trimmed
    return null
  }
}

/**
 * Filters candidate folder paths down to deduplicated real directories that exist on disk,
 * preserving deterministic input order.
 */
export async function existingDirs(
  candidates: readonly string[],
  p: PathApi = nodePath,
  ignoreCase = process.platform !== 'linux',
  allowUnresolvedOnPermError = false
): Promise<string[]> {
  const unique = dedupePaths(candidates, p, ignoreCase)
  const resolved: Array<string | null> = Array(unique.length).fill(null)
  await forEachConcurrent(
    unique.map((candidate, index) => ({ candidate, index })),
    8,
    async ({ candidate, index }) => {
      resolved[index] = await resolveExistingDir(candidate, p, allowUnresolvedOnPermError)
    }
  )
  return dedupePaths(
    resolved.filter((dir): dir is string => dir !== null),
    p,
    ignoreCase
  )
}

/**
 * Finds Chromium-style cache subdirectories inside a `User Data` folder (per-profile `Cache`,
 * `Code Cache`, `GPUCache`, plus top-level `GrShaderCache` and `ShaderCache`). Never returns
 * cookies, bookmarks, history, extensions or profile root folders.
 */
export async function chromiumProfileCaches(userDataDir: string, p: PathApi): Promise<string[]> {
  let entries
  try {
    entries = await fs.readdir(nativePath(userDataDir), { withFileTypes: true })
  } catch {
    return []
  }
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  const candidates: string[] = []
  for (const name of ['GrShaderCache', 'ShaderCache']) {
    candidates.push(p.join(userDataDir, name))
  }
  for (const entry of sorted) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (!/^(Default|Profile \d+|Guest Profile|System Profile)$/i.test(entry.name)) continue
    const profile = p.join(userDataDir, entry.name)
    for (const cacheDir of ['Cache', 'Code Cache', 'GPUCache']) {
      candidates.push(p.join(profile, cacheDir))
    }
  }
  return candidates
}

/**
 * Finds Firefox cache subdirectories inside a local-cache `Profiles` folder (`cache2`,
 * `startupCache`, `thumbnails`), in deterministic profile-name order.
 */
export async function firefoxProfileCaches(profilesDir: string, p: PathApi): Promise<string[]> {
  let entries
  try {
    entries = await fs.readdir(nativePath(profilesDir), { withFileTypes: true })
  } catch {
    return []
  }
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  const candidates: string[] = []
  for (const entry of sorted) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const profile = p.join(profilesDir, entry.name)
    for (const cacheDir of ['cache2', 'startupCache', 'thumbnails']) {
      candidates.push(p.join(profile, cacheDir))
    }
  }
  return candidates
}

/** Discovers Steam shader cache folders (`steamapps/shadercache`) across all Steam libraries. */
export async function steamShaderRules(
  roots: readonly string[],
  p: PathApi,
  ignoreCase: boolean
): Promise<CleanupRule[]> {
  const libraries = await steamLibraryFolders([...roots], p)
  const existing: Array<{ library: string; shaderDir: string }> = []
  const seen = new Set<string>()
  for (const library of libraries) {
    const candidate = p.join(library, 'steamapps', 'shadercache')
    const dir = await resolveExistingDir(candidate, p)
    if (!dir) continue
    const key = ignoreCase ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    existing.push({ library, shaderDir: dir })
  }
  return existing.map(({ library, shaderDir }) => ({
    ruleId: `steam-shadercache:${ignoreCase ? library.toLowerCase() : library}`,
    name: existing.length === 1 ? 'Steam shader cache' : `Steam shader cache (${p.basename(library) || library})`,
    category: 'game',
    description: 'Pre-compiled game shaders. Steam rebuilds them automatically when you launch a game.',
    paths: [shaderDir],
    canTrash: true,
    hint: 'Close Steam before moving shader caches to avoid files being in use.'
  }))
}

/** Expands existing roots with their canonical real paths so short names and linked homes match. */
async function expandRealRoots(roots: readonly string[], p: PathApi, ignoreCase: boolean): Promise<string[]> {
  const expanded = [...roots]
  await forEachConcurrent(roots, 8, async (root) => {
    if (!root || !p.isAbsolute(root)) return
    try {
      const real = displayPath(await fs.realpath(nativePath(root)))
      if (real) expanded.push(real)
    } catch {
      /* root does not exist on this system */
    }
  })
  return dedupePaths(expanded, p, ignoreCase)
}

/**
 * Resolves candidate rules to existing, non-symlink directories, preserving deterministic rule and
 * path order and comparing real paths on both sides against protected and system directories.
 */
export async function materializeRules(
  rules: readonly CleanupRule[],
  protectedRoots: readonly string[],
  forbiddenAncestors: readonly string[],
  p: PathApi,
  ignoreCase: boolean
): Promise<CleanupRule[]> {
  const [realProtected, realForbidden] = await Promise.all([
    expandRealRoots(protectedRoots, p, ignoreCase),
    expandRealRoots(forbiddenAncestors, p, ignoreCase)
  ])
  const allProtected = [...protectedRoots, ...realProtected]
  const allForbidden = [...forbiddenAncestors, ...realForbidden]

  const materialized: Array<CleanupRule | null> = Array(rules.length).fill(null)
  await forEachConcurrent(
    rules.map((rule, index) => ({ rule, index })),
    6,
    async ({ rule, index }) => {
      const dirs = await existingDirs(rule.paths, p, ignoreCase, !rule.canTrash)
      const filtered = rule.canTrash
        ? dirs.filter((dir) => isSafeTrashTarget(dir, allProtected, allForbidden, p, ignoreCase))
        : dirs
      if (!filtered.length) return
      const location = rule.location
        ? ((await resolveExistingDir(rule.location, p, !rule.canTrash)) ?? filtered[0])
        : filtered[0]
      materialized[index] = {
        ...rule,
        paths: filtered,
        location
      }
    }
  )
  return materialized.filter((rule): rule is CleanupRule => rule !== null)
}
