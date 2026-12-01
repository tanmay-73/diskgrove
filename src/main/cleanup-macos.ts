import path from 'node:path'
import { dedupePaths, materializeRules, steamShaderRules, type CleanupRule } from './cleanup-common'

function cleanPosixDir(raw: string | undefined): string | null {
  if (!raw) return null
  const value = raw.trim()
  if (!value.startsWith('/') || value.includes('\0')) return null
  const norm = path.posix.normalize(value)
  return norm === '/' ? '/' : norm.replace(/\/+$/, '')
}

function sameMacPath(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** Directories that macOS cleanup rules must never trash or contain when trashing. */
export function macProtectedRoots(home: string): {
  protectedRoots: string[]
  forbiddenAncestors: string[]
} {
  const p = path.posix
  return {
    protectedRoots: [
      home,
      p.dirname(home),
      p.join(home, 'Library'),
      p.join(home, 'Library', 'Caches'),
      p.join(home, 'Library', 'Application Support'),
      p.join(home, '.Trash'),
      p.join(home, '.npm')
    ],
    forbiddenAncestors: ['/System', '/usr', '/bin', '/sbin', '/etc', '/Library', '/Applications']
  }
}

/** Candidate macOS cleanup rules (before checking disk or reading Steam VDFs) for testing and discovery. */
export function macStaticRules(
  home: string,
  env: NodeJS.ProcessEnv = process.env
): { rules: CleanupRule[]; steamRoots: string[] } {
  const p = path.posix
  const caches = p.join(home, 'Library', 'Caches')

  const rules: CleanupRule[] = [
    // 1. Trash (reveal-only; empty from Finder).
    {
      ruleId: 'mac-trash',
      name: 'Trash',
      category: 'trash',
      description: 'Items waiting in your Trash folder.',
      paths: [p.join(home, '.Trash')],
      canTrash: false,
      hint: 'Empty Trash from Finder to free this space.'
    }
  ]

  // 2. Temporary files (reveal-only).
  const userTemp = dedupePaths(
    [...(env.TMPDIR?.startsWith('/') ? [env.TMPDIR] : []), p.join(caches, 'TemporaryItems')],
    p,
    true
  )
  if (userTemp.length) {
    rules.push({
      ruleId: 'mac-user-temp',
      name: 'User temporary files',
      category: 'temp',
      description: 'Temporary files created by apps for your session.',
      paths: userTemp,
      canTrash: false,
      hint: 'Running apps keep open files here. Reveal or scan to inspect old items.'
    })
  }
  rules.push({
    ruleId: 'mac-system-temp',
    name: 'System temporary files (/private/tmp)',
    category: 'temp',
    description: 'Shared system temporary files.',
    paths: ['/private/tmp'],
    canTrash: false,
    hint: 'Shared system temporary folder. Inspect before removing files.'
  })

  // 3. Browser caches (all under ~/Library/Caches, strictly cache-only).
  const browsers: Array<[id: string, name: string, rel: string]> = [
    ['mac-chrome-cache', 'Google Chrome cache', 'Google/Chrome'],
    ['mac-edge-cache', 'Microsoft Edge cache', 'Microsoft Edge'],
    ['mac-brave-cache', 'Brave cache', 'BraveSoftware/Brave-Browser'],
    ['mac-vivaldi-cache', 'Vivaldi cache', 'Vivaldi'],
    ['mac-opera-cache', 'Opera cache', 'com.operasoftware.Opera'],
    ['mac-arc-cache', 'Arc cache', 'company.thebrowser.Browser'],
    ['mac-firefox-cache', 'Mozilla Firefox cache', 'Firefox/Profiles'],
    ['mac-safari-cache', 'Safari cache', 'com.apple.Safari']
  ]
  for (const [ruleId, name, rel] of browsers) {
    rules.push({
      ruleId,
      name,
      category: 'browser',
      description: 'Cached web pages and media. Your browser rebuilds this cache as you browse.',
      paths: [p.join(caches, rel)],
      canTrash: true,
      hint: `Close ${name.replace(/ cache$/i, '')} before moving its cache to Trash.`
    })
  }

  // 4. npm cache (custom env overrides are reveal-only so arbitrary folders can never be trashed).
  const npmDefaultRoot = p.join(home, '.npm')
  const npmEnv = cleanPosixDir(env.npm_config_cache)
  if (npmEnv && !sameMacPath(npmEnv, npmDefaultRoot)) {
    rules.push({
      ruleId: 'mac-npm-cache',
      name: 'npm cache',
      category: 'package',
      description: 'Custom npm cache location from npm_config_cache.',
      paths: [npmEnv],
      canTrash: false,
      hint: 'Custom cache location from npm_config_cache. Reveal or scan to remove files safely.'
    })
  } else {
    rules.push({
      ruleId: 'mac-npm-cache',
      name: 'npm cache',
      category: 'package',
      description: 'Cached npm package tarballs and logs. npm downloads packages again when needed.',
      paths: [p.join(npmDefaultRoot, '_cacache'), p.join(npmDefaultRoot, '_logs')],
      canTrash: true,
      hint: 'Safe to move to Trash when no npm install is running.'
    })
  }

  // 5. pip cache (custom env overrides are reveal-only).
  const pipDefault = p.join(caches, 'pip')
  const pipEnv = cleanPosixDir(env.PIP_CACHE_DIR)
  if (pipEnv && !sameMacPath(pipEnv, pipDefault)) {
    rules.push({
      ruleId: 'mac-pip-cache',
      name: 'pip cache',
      category: 'package',
      description: 'Custom pip cache location from PIP_CACHE_DIR.',
      paths: [pipEnv],
      canTrash: false,
      hint: 'Custom cache location from PIP_CACHE_DIR. Reveal or scan to remove files safely.'
    })
  } else {
    rules.push({
      ruleId: 'mac-pip-cache',
      name: 'pip cache',
      category: 'package',
      description: 'Cached Python wheels and downloaded packages. pip downloads them again if needed.',
      paths: [pipDefault],
      canTrash: true,
      hint: 'Safe to move to Trash when no pip install is running.'
    })
  }

  // 6. Homebrew cache (custom env overrides are reveal-only).
  const brewDefault = p.join(caches, 'Homebrew')
  const brewEnv = cleanPosixDir(env.HOMEBREW_CACHE)
  if (brewEnv && !sameMacPath(brewEnv, brewDefault)) {
    rules.push({
      ruleId: 'mac-homebrew-cache',
      name: 'Homebrew cache',
      category: 'package',
      description: 'Custom Homebrew cache location from HOMEBREW_CACHE.',
      paths: [brewEnv],
      canTrash: false,
      hint: 'Custom cache location from HOMEBREW_CACHE. Reveal or scan to remove files safely.'
    })
  } else {
    rules.push({
      ruleId: 'mac-homebrew-cache',
      name: 'Homebrew cache',
      category: 'package',
      description: 'Downloaded Homebrew bottles and source archives. Homebrew re-downloads them when needed.',
      paths: [brewDefault],
      canTrash: true,
      hint: 'Safe to move to Trash, or run brew cleanup in a terminal.'
    })
  }

  const steamRoots = [p.join(home, 'Library', 'Application Support', 'Steam')]
  return { rules, steamRoots }
}

export async function discoverMacCleanup(home: string, env: NodeJS.ProcessEnv = process.env): Promise<CleanupRule[]> {
  const p = path.posix
  const { rules, steamRoots } = macStaticRules(home, env)
  const steamRules = await steamShaderRules(steamRoots, p, true)
  const { protectedRoots, forbiddenAncestors } = macProtectedRoots(home)
  return materializeRules([...rules, ...steamRules], protectedRoots, forbiddenAncestors, p, true)
}
