import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { cleanFolder } from './apps-windows'
import {
  chromiumProfileCaches,
  dedupePaths,
  firefoxProfileCaches,
  materializeRules,
  steamShaderRules,
  type CleanupRule
} from './cleanup-common'
import { listDrives, powershellPath } from './drives'

const execFileAsync = promisify(execFile)

// Reads only the current user's SID, which names their Recycle Bin folders, and Steam's install path
// from the registry.
const WINDOWS_QUERY_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  "$steam = @(foreach ($key in 'HKCU:\\SOFTWARE\\Valve\\Steam', 'HKLM:\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'HKLM:\\SOFTWARE\\Valve\\Steam') { $p = Get-ItemProperty -Path $key; if ($p.SteamPath) { [string]$p.SteamPath }; if ($p.InstallPath) { [string]$p.InstallPath } })",
  '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '@{ Sid = [string]$sid; Steam = $steam } | ConvertTo-Json -Compress'
].join('\n')

function defined(...values: Array<string | undefined>): string[] {
  return values.filter((v): v is string => Boolean(v && v.trim()))
}

function sameWinPath(a: string, b: string): boolean {
  const norm = (v: string) => path.win32.normalize(v).replace(/\\+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** Directories that Windows cleanup rules must never trash or contain when trashing. */
export function windowsProtectedRoots(env: NodeJS.ProcessEnv = process.env): {
  protectedRoots: string[]
  forbiddenAncestors: string[]
} {
  const local = env.LOCALAPPDATA
  const roaming = env.APPDATA
  const home = env.USERPROFILE
  const windows = env.SystemRoot || env.windir || 'C:\\Windows'
  const programFiles = defined(env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)'])
  return {
    protectedRoots: defined(
      home,
      home && path.win32.dirname(home),
      local,
      roaming,
      env.ProgramData,
      ...programFiles,
      local && path.win32.join(local, 'Temp'),
      local && path.win32.join(local, 'npm-cache'),
      roaming && path.win32.join(roaming, 'npm-cache'),
      local && path.win32.join(local, 'Google', 'Chrome', 'User Data'),
      local && path.win32.join(local, 'Microsoft', 'Edge', 'User Data'),
      local && path.win32.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      local && path.win32.join(local, 'Vivaldi', 'User Data'),
      local && path.win32.join(local, 'Mozilla', 'Firefox', 'Profiles'),
      roaming && path.win32.join(roaming, 'Mozilla', 'Firefox')
    ),
    forbiddenAncestors: defined(windows, ...programFiles, env.ProgramData)
  }
}

/** Candidate Windows cleanup rules (without profile expansion or Steam VDF walks) for testing and discovery. */
export function windowsStaticRules(
  env: NodeJS.ProcessEnv,
  fixedDriveRoots: readonly string[],
  userSid: string | null
): {
  rules: CleanupRule[]
  chromiumBrowsers: Array<{ ruleId: string; name: string; userData: string }>
  firefoxProfilesDir: string | null
  steamDefaultRoots: string[]
} {
  const p = path.win32
  const local = cleanFolder(env.LOCALAPPDATA)
  const roaming = cleanFolder(env.APPDATA)
  const windows = cleanFolder(env.SystemRoot || env.windir) ?? 'C:\\Windows'
  const systemDrive = env.SystemDrive && /^[A-Za-z]:$/.test(env.SystemDrive) ? `${env.SystemDrive}\\` : 'C:\\'

  const rules: CleanupRule[] = []

  // 1. Recycle Bin across fixed local drives (reveal-only; empty via Explorer). Each account has its
  // own folder named by its SID. Without the SID there is no row, as other accounts' files would count.
  if (userSid) {
    const driveRoots = dedupePaths(fixedDriveRoots.length ? fixedDriveRoots : [systemDrive], p, true)
    rules.push({
      ruleId: 'win-recycle-bin',
      name: 'Recycle Bin',
      category: 'trash',
      description: 'Files you moved to the Recycle Bin on your local drives.',
      paths: driveRoots.map((root) => p.join(root, '$Recycle.Bin', userSid)),
      reveal: 'recycle-bin',
      // Windows keeps this file even in an empty Recycle Bin.
      ignoreRootFiles: ['desktop.ini'],
      canTrash: false,
      hint: 'Empty the Recycle Bin from Explorer or the desktop to free this space.'
    })
  }

  // 2. Temporary files (reveal-only so active app temp files are not disrupted).
  const userTempPaths = dedupePaths(
    defined(
      cleanFolder(env.TEMP) ?? undefined,
      cleanFolder(env.TMP) ?? undefined,
      local ? p.join(local, 'Temp') : undefined
    ),
    p,
    true
  )
  if (userTempPaths.length) {
    rules.push({
      ruleId: 'win-user-temp',
      name: 'User temporary files',
      category: 'temp',
      description: 'Temporary files created by apps and installers for your account.',
      paths: userTempPaths,
      canTrash: false,
      hint: 'Running apps keep open files here. Reveal or scan to remove old items safely.'
    })
  }
  rules.push({
    ruleId: 'win-system-temp',
    name: 'Windows temporary files',
    category: 'temp',
    description: 'System-wide temporary files in Windows\\Temp.',
    paths: [p.join(windows, 'Temp')],
    canTrash: false,
    hint: 'System-managed temporary folder. Reveal or scan to inspect old files.'
  })

  // 3. Browser caches (Opera directly holds cache folders; Chromium browsers hold profile subfolders).
  const chromiumBrowsers: Array<{ ruleId: string; name: string; userData: string }> = []
  if (local) {
    chromiumBrowsers.push(
      {
        ruleId: 'win-chrome-cache',
        name: 'Google Chrome cache',
        userData: p.join(local, 'Google', 'Chrome', 'User Data')
      },
      {
        ruleId: 'win-edge-cache',
        name: 'Microsoft Edge cache',
        userData: p.join(local, 'Microsoft', 'Edge', 'User Data')
      },
      {
        ruleId: 'win-brave-cache',
        name: 'Brave cache',
        userData: p.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')
      },
      { ruleId: 'win-vivaldi-cache', name: 'Vivaldi cache', userData: p.join(local, 'Vivaldi', 'User Data') }
    )
    const operaDirs = [
      p.join(local, 'Opera Software', 'Opera Stable'),
      p.join(local, 'Opera Software', 'Opera GX Stable')
    ]
    rules.push({
      ruleId: 'win-opera-cache',
      name: 'Opera cache',
      category: 'browser',
      description: 'Cached web pages, scripts and GPU shaders. Opera rebuilds them as you browse.',
      paths: operaDirs.flatMap((dir) => ['Cache', 'Code Cache', 'GPUCache', 'System Cache'].map((c) => p.join(dir, c))),
      canTrash: true,
      hint: 'Close Opera before moving its cache to the Recycle Bin.'
    })
  }
  const firefoxProfilesDir = local ? p.join(local, 'Mozilla', 'Firefox', 'Profiles') : null

  // 4. npm cache (custom env overrides are reveal-only so arbitrary folders can never be trashed).
  const npmDefaults = defined(
    local ? p.join(local, 'npm-cache') : undefined,
    roaming ? p.join(roaming, 'npm-cache') : undefined
  )
  const npmEnv = cleanFolder(env.npm_config_cache)
  const npmIsCustom = Boolean(npmEnv && !npmDefaults.some((d) => sameWinPath(d, npmEnv)))
  if (npmIsCustom && npmEnv) {
    rules.push({
      ruleId: 'win-npm-cache',
      name: 'npm cache',
      category: 'package',
      description: 'Custom npm cache location from npm_config_cache.',
      paths: [npmEnv],
      canTrash: false,
      hint: 'Custom cache location from npm_config_cache. Reveal or scan to remove files safely.'
    })
  } else if (npmDefaults.length) {
    rules.push({
      ruleId: 'win-npm-cache',
      name: 'npm cache',
      category: 'package',
      description: 'Cached npm package tarballs and logs. npm downloads packages again when needed.',
      // Leaves out _npx, which holds the packages that running npx tools use.
      paths: npmDefaults.flatMap((dir) => [p.join(dir, '_cacache'), p.join(dir, '_logs')]),
      canTrash: true,
      hint: 'Safe to move to the Recycle Bin when no npm install is running.'
    })
  }

  // 5. pip cache (custom env overrides are reveal-only so arbitrary folders can never be trashed).
  const pipDefault = local ? p.join(local, 'pip', 'Cache') : null
  const pipEnv = cleanFolder(env.PIP_CACHE_DIR)
  const pipIsCustom = Boolean(pipEnv && (!pipDefault || !sameWinPath(pipDefault, pipEnv)))
  if (pipIsCustom && pipEnv) {
    rules.push({
      ruleId: 'win-pip-cache',
      name: 'pip cache',
      category: 'package',
      description: 'Custom pip cache location from PIP_CACHE_DIR.',
      paths: [pipEnv],
      canTrash: false,
      hint: 'Custom cache location from PIP_CACHE_DIR. Reveal or scan to remove files safely.'
    })
  } else if (pipDefault) {
    rules.push({
      ruleId: 'win-pip-cache',
      name: 'pip cache',
      category: 'package',
      description: 'Cached Python wheels and downloaded packages. pip downloads them again if needed.',
      paths: [pipDefault],
      canTrash: true,
      hint: 'Safe to move to the Recycle Bin when no pip install is running.'
    })
  }

  const x86 = cleanFolder(env['ProgramFiles(x86)']) ?? 'C:\\Program Files (x86)'
  const x64 = cleanFolder(env.ProgramFiles) ?? 'C:\\Program Files'
  const steamDefaultRoots = dedupePaths([p.join(x86, 'Steam'), p.join(x64, 'Steam')], p, true)

  return { rules, chromiumBrowsers, firefoxProfilesDir, steamDefaultRoots }
}

interface WindowsQuery {
  userSid: string | null
  steamRoots: string[]
}

/** Checks the query's output: the SID becomes part of a path, so anything but a plain SID is dropped. */
export function parseWindowsQuery(stdout: string): WindowsQuery {
  const parsed: unknown = JSON.parse(stdout.replace(/^\uFEFF/, '') || '{}')
  const { Sid, Steam } = (parsed ?? {}) as { Sid?: unknown; Steam?: unknown }
  return {
    userSid: typeof Sid === 'string' && /^S-1(-\d+)+$/.test(Sid) ? Sid : null,
    steamRoots: (Array.isArray(Steam) ? Steam : [Steam]).flatMap((value) => cleanFolder(value) ?? [])
  }
}

async function queryWindows(): Promise<WindowsQuery> {
  try {
    const { stdout } = await execFileAsync(
      powershellPath(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(WINDOWS_QUERY_SCRIPT, 'utf16le').toString('base64')
      ],
      { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 }
    )
    return parseWindowsQuery(stdout)
  } catch {
    return { userSid: null, steamRoots: [] }
  }
}

/**
 * Opens the Recycle Bin in Explorer. Its folders on disk are hidden, so they cannot be selected
 * there. Resolves once Explorer starts: its exit code is not zero even when the window opens.
 */
export function openRecycleBin(): Promise<void> {
  // Avoid resolving explorer.exe through PATH.
  const explorer = path.win32.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'explorer.exe')
  return new Promise((resolve, reject) => {
    const child = spawn(explorer, ['shell:RecycleBinFolder'], { detached: true, stdio: 'ignore' })
    child.once('error', () => reject(new Error('Could not open the Recycle Bin')))
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

export async function discoverWindowsCleanup(env: NodeJS.ProcessEnv = process.env): Promise<CleanupRule[]> {
  const p = path.win32
  const [drives, { userSid, steamRoots }] = await Promise.all([listDrives().catch(() => []), queryWindows()])
  const fixedDrives = drives.filter((d) => d.kind === 'fixed').map((d) => d.path)
  const { rules, chromiumBrowsers, firefoxProfilesDir, steamDefaultRoots } = windowsStaticRules(
    env,
    fixedDrives,
    userSid
  )

  const [browserRules, firefoxCaches, steamRules] = await Promise.all([
    Promise.all(
      chromiumBrowsers.map(async (browser): Promise<CleanupRule | null> => {
        const caches = await chromiumProfileCaches(browser.userData, p)
        if (!caches.length) return null
        return {
          ruleId: browser.ruleId,
          name: browser.name,
          category: 'browser',
          description: 'Cached web pages, scripts and GPU shaders. Your browser rebuilds them as you browse.',
          paths: caches,
          canTrash: true,
          hint: `Close ${browser.name.replace(/ cache$/i, '')} before moving its cache to the Recycle Bin.`
        }
      })
    ),
    firefoxProfilesDir ? firefoxProfileCaches(firefoxProfilesDir, p) : Promise.resolve([]),
    steamShaderRules(dedupePaths([...steamRoots, ...steamDefaultRoots], p, true), p, true)
  ])

  const allRules: CleanupRule[] = [...rules]
  for (const rule of browserRules) if (rule) allRules.push(rule)
  if (firefoxCaches.length) {
    allRules.push({
      ruleId: 'win-firefox-cache',
      name: 'Mozilla Firefox cache',
      category: 'browser',
      description: 'Cached web pages and startup caches from Local AppData. Bookmarks and profiles are untouched.',
      paths: firefoxCaches,
      canTrash: true,
      hint: 'Close Firefox before moving its cache to the Recycle Bin.'
    })
  }
  allRules.push(...steamRules)

  const { protectedRoots, forbiddenAncestors } = windowsProtectedRoots(env)
  // Steam libraries can sit under C:\Program Files (x86)\Steam; allow steamapps\shadercache explicitly
  // while keeping Program Files forbidden for all other rules.
  const regularRules = allRules.filter((r) => r.category !== 'game')
  const gameRules = allRules.filter((r) => r.category === 'game')
  const [materializedRegular, materializedGames] = await Promise.all([
    materializeRules(regularRules, protectedRoots, forbiddenAncestors, p, true),
    materializeRules(gameRules, protectedRoots, [env.SystemRoot || env.windir || 'C:\\Windows'], p, true)
  ])
  return [...materializedRegular, ...materializedGames]
}
