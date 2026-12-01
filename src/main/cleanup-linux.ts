import path from 'node:path'
import { isWithin } from '@shared/paths'
import { linuxGameLibraries } from './apps-linux'
import { dedupePaths, materializeRules, steamShaderRules, type CleanupRule } from './cleanup-common'

function cleanPosixDir(raw: string | undefined): string | null {
  if (!raw) return null
  const value = raw.trim()
  if (!value.startsWith('/') || value.includes('\0')) return null
  const norm = path.posix.normalize(value)
  return norm === '/' ? '/' : norm.replace(/\/+$/, '')
}

/** The cache folder apps use, and whether XDG_CACHE_HOME moved it away from `~/.cache`. */
function linuxCacheHome(home: string, env: NodeJS.ProcessEnv): { cacheHome: string; custom: boolean } {
  const standard = path.posix.join(home, '.cache')
  const cacheHome = cleanPosixDir(env.XDG_CACHE_HOME) ?? standard
  return { cacheHome, custom: cacheHome !== standard }
}

/** Browser profiles, which hold bookmarks, history, cookies and passwords. */
function linuxBrowserProfiles(home: string, env: NodeJS.ProcessEnv): string[] {
  const p = path.posix
  const flatpak = (appId: string, ...rest: string[]) => p.join(home, '.var', 'app', appId, ...rest)
  const configHomes = [p.join(home, '.config'), cleanPosixDir(env.XDG_CONFIG_HOME) ?? p.join(home, '.config')]
  const names = ['google-chrome', 'chromium', 'microsoft-edge', 'BraveSoftware', 'vivaldi', 'opera', 'mozilla']
  return dedupePaths(
    [
      ...configHomes.flatMap((config) => names.map((name) => p.join(config, name))),
      p.join(home, '.mozilla'),
      p.join(home, 'snap', 'firefox', 'common', '.mozilla'),
      flatpak('org.mozilla.firefox', '.mozilla'),
      ...[
        'com.google.Chrome',
        'org.chromium.Chromium',
        'com.microsoft.Edge',
        'com.brave.Browser',
        'org.mozilla.firefox'
      ].map((appId) => flatpak(appId, 'config'))
    ],
    p,
    false
  )
}

/** Directories that Linux cleanup rules must never trash or contain when trashing. */
export function linuxProtectedRoots(
  home: string,
  env: NodeJS.ProcessEnv = process.env
): {
  protectedRoots: string[]
  forbiddenAncestors: string[]
} {
  const p = path.posix
  const { cacheHome } = linuxCacheHome(home, env)
  const profiles = linuxBrowserProfiles(home, env)
  const dataHome = env.XDG_DATA_HOME?.startsWith('/') ? env.XDG_DATA_HOME : p.join(home, '.local', 'share')
  const configHome = env.XDG_CONFIG_HOME?.startsWith('/') ? env.XDG_CONFIG_HOME : p.join(home, '.config')
  return {
    protectedRoots: [
      home,
      p.dirname(home),
      cacheHome,
      dataHome,
      configHome,
      p.join(home, '.local'),
      p.join(home, '.npm'),
      p.join(home, '.var'),
      p.join(home, '.var', 'app'),
      p.join(dataHome, 'Trash'),
      '/tmp',
      '/var/tmp',
      ...profiles
    ],
    forbiddenAncestors: [
      ...profiles,
      '/usr',
      '/bin',
      '/sbin',
      '/etc',
      '/lib',
      '/lib64',
      '/boot',
      '/dev',
      '/proc',
      '/sys',
      '/var/cache'
    ]
  }
}

/** Candidate Linux cleanup rules (before checking disk or reading Steam VDFs) for testing and discovery. */
export function linuxStaticRules(
  home: string,
  env: NodeJS.ProcessEnv = process.env
): { rules: CleanupRule[]; steamRoots: string[] } {
  const p = path.posix
  const { cacheHome, custom: customCacheHome } = linuxCacheHome(home, env)
  const profiles = linuxBrowserProfiles(home, env)
  const dataHome = env.XDG_DATA_HOME?.startsWith('/') ? env.XDG_DATA_HOME : p.join(home, '.local', 'share')

  // XDG_CACHE_HOME can name any folder, so nothing found through it may be moved.
  const customCacheHint =
    'Custom cache location from XDG_CACHE_HOME. Reveal or scan to check its contents before removing anything.'

  const rules: CleanupRule[] = [
    // 1. Trash (reveal-only; empty via file manager).
    {
      ruleId: 'linux-trash',
      name: 'Trash',
      category: 'trash',
      description: 'Files waiting in your Trash folder.',
      paths: [p.join(dataHome, 'Trash', 'files')],
      canTrash: false,
      hint: 'Empty Trash from your file manager to free this space.'
    },
    // 2. Temporary files (reveal-only).
    {
      ruleId: 'linux-tmp',
      name: 'Temporary files (/tmp)',
      category: 'temp',
      description: 'Shared temporary files and sockets.',
      paths: ['/tmp'],
      canTrash: false,
      hint: 'Shared system temporary folder with active files. Reveal or scan to inspect.'
    },
    {
      ruleId: 'linux-var-tmp',
      name: 'Persistent temp files (/var/tmp)',
      category: 'temp',
      description: 'Temporary files preserved across reboots.',
      paths: ['/var/tmp'],
      canTrash: false,
      hint: 'Shared system temporary folder. Reveal or scan to inspect old files.'
    }
  ]

  // Skip TMPDIR when it is /tmp, /var/tmp, or already nested inside either one.
  const customTmp = cleanPosixDir(env.TMPDIR)
  if (customTmp && !isWithin('/tmp', customTmp) && !isWithin('/var/tmp', customTmp)) {
    rules.push({
      ruleId: 'linux-user-tmpdir',
      name: 'User temporary files ($TMPDIR)',
      category: 'temp',
      description: 'Temporary files in your custom TMPDIR folder.',
      paths: [customTmp],
      canTrash: false,
      hint: 'Running apps may hold open files here. Reveal or scan to inspect.'
    })
  }

  // 3. Browser caches (native XDG cache + Flatpak + Snap).
  const flatpakCache = (appId: string) => p.join(home, '.var', 'app', appId, 'cache')
  const browsers: Array<{ ruleId: string; name: string; paths: string[] }> = [
    {
      ruleId: 'linux-chrome-cache',
      name: 'Google Chrome cache',
      paths: [p.join(cacheHome, 'google-chrome'), flatpakCache('com.google.Chrome')]
    },
    {
      ruleId: 'linux-chromium-cache',
      name: 'Chromium cache',
      paths: [p.join(cacheHome, 'chromium'), flatpakCache('org.chromium.Chromium')]
    },
    {
      ruleId: 'linux-edge-cache',
      name: 'Microsoft Edge cache',
      paths: [p.join(cacheHome, 'microsoft-edge'), flatpakCache('com.microsoft.Edge')]
    },
    {
      ruleId: 'linux-brave-cache',
      name: 'Brave cache',
      paths: [p.join(cacheHome, 'BraveSoftware', 'Brave-Browser'), flatpakCache('com.brave.Browser')]
    },
    {
      ruleId: 'linux-vivaldi-cache',
      name: 'Vivaldi cache',
      paths: [p.join(cacheHome, 'vivaldi')]
    },
    {
      ruleId: 'linux-opera-cache',
      name: 'Opera cache',
      paths: [p.join(cacheHome, 'opera')]
    },
    {
      ruleId: 'linux-firefox-cache',
      name: 'Mozilla Firefox cache',
      paths: [
        p.join(cacheHome, 'mozilla', 'firefox'),
        flatpakCache('org.mozilla.firefox'),
        p.join(home, 'snap', 'firefox', 'common', '.cache', 'mozilla', 'firefox')
      ]
    }
  ]
  for (const browser of browsers) {
    // The first path is in the cache home. The others are fixed Flatpak and Snap folders, which stay movable.
    const [nativeCache, ...sandboxed] = browser.paths
    const movable = customCacheHome ? sandboxed : browser.paths
    if (movable.length) {
      rules.push({
        ruleId: browser.ruleId,
        name: browser.name,
        category: 'browser',
        description: 'Cached web pages and scripts. Your browser rebuilds this cache as you browse.',
        paths: dedupePaths(movable, p, false),
        canTrash: true,
        hint: `Close ${browser.name.replace(/ cache$/i, '')} before moving its cache to Trash.`
      })
    }
    // When both variables name one folder, this is the browser's profile and not a cache.
    if (customCacheHome && !profiles.some((profile) => isWithin(profile, nativeCache))) {
      rules.push({
        ruleId: `${browser.ruleId}-custom`,
        name: `${browser.name} (custom location)`,
        category: 'browser',
        description: 'Custom browser cache location from XDG_CACHE_HOME.',
        paths: [nativeCache],
        canTrash: false,
        hint: customCacheHint
      })
    }
  }

  // 4. npm cache (custom env overrides are reveal-only so arbitrary folders can never be trashed).
  const npmDefaultRoot = p.join(home, '.npm')
  const npmEnv = cleanPosixDir(env.npm_config_cache)
  if (npmEnv && npmEnv !== npmDefaultRoot) {
    rules.push({
      ruleId: 'linux-npm-cache',
      name: 'npm cache',
      category: 'package',
      description: 'Custom npm cache location from npm_config_cache.',
      paths: [npmEnv],
      canTrash: false,
      hint: 'Custom cache location from npm_config_cache. Reveal or scan to remove files safely.'
    })
  } else {
    rules.push({
      ruleId: 'linux-npm-cache',
      name: 'npm cache',
      category: 'package',
      description: 'Cached npm package tarballs and logs. npm downloads packages again when needed.',
      paths: [p.join(npmDefaultRoot, '_cacache'), p.join(npmDefaultRoot, '_logs')],
      canTrash: true,
      hint: 'Safe to move to Trash when no npm install is running.'
    })
  }

  // 5. pip cache (custom env overrides are reveal-only).
  const pipDefault = p.join(cacheHome, 'pip')
  const pipEnv = cleanPosixDir(env.PIP_CACHE_DIR)
  if (pipEnv && pipEnv !== pipDefault) {
    rules.push({
      ruleId: 'linux-pip-cache',
      name: 'pip cache',
      category: 'package',
      description: 'Custom pip cache location from PIP_CACHE_DIR.',
      paths: [pipEnv],
      canTrash: false,
      hint: 'Custom cache location from PIP_CACHE_DIR. Reveal or scan to remove files safely.'
    })
  } else {
    rules.push({
      ruleId: 'linux-pip-cache',
      name: 'pip cache',
      category: 'package',
      description: 'Cached Python wheels and downloaded packages. pip downloads them again if needed.',
      paths: [pipDefault],
      canTrash: !customCacheHome,
      hint: customCacheHome ? customCacheHint : 'Safe to move to Trash when no pip install is running.'
    })
  }

  // 6. Homebrew cache (custom env overrides are reveal-only).
  const brewDefault = p.join(cacheHome, 'Homebrew')
  const brewEnv = cleanPosixDir(env.HOMEBREW_CACHE)
  if (brewEnv && brewEnv !== brewDefault) {
    rules.push({
      ruleId: 'linux-homebrew-cache',
      name: 'Homebrew cache',
      category: 'package',
      description: 'Custom Homebrew cache location from HOMEBREW_CACHE.',
      paths: [brewEnv],
      canTrash: false,
      hint: 'Custom cache location from HOMEBREW_CACHE. Reveal or scan to remove files safely.'
    })
  } else {
    rules.push({
      ruleId: 'linux-homebrew-cache',
      name: 'Homebrew cache',
      category: 'package',
      description: 'Downloaded Homebrew bottles and source archives. Homebrew re-downloads them when needed.',
      paths: [brewDefault],
      canTrash: !customCacheHome,
      hint: customCacheHome ? customCacheHint : 'Safe to move to Trash, or run brew cleanup in a terminal.'
    })
  }

  // 7. apt cache (root-owned system package cache — reveal-only).
  rules.push({
    ruleId: 'linux-apt-cache',
    name: 'apt package cache',
    category: 'package',
    description: 'Downloaded .deb packages cached by apt in /var/cache/apt/archives.',
    paths: ['/var/cache/apt/archives'],
    canTrash: false,
    hint: 'System-owned package cache. Run sudo apt clean in a terminal to clear it.'
  })

  const { steamRoots } = linuxGameLibraries(home, env)
  return { rules, steamRoots }
}

export async function discoverLinuxCleanup(home: string, env: NodeJS.ProcessEnv = process.env): Promise<CleanupRule[]> {
  const p = path.posix
  const { rules, steamRoots } = linuxStaticRules(home, env)
  const steamRules = await steamShaderRules(steamRoots, p, false)
  const { protectedRoots, forbiddenAncestors } = linuxProtectedRoots(home, env)
  return materializeRules([...rules, ...steamRules], protectedRoots, forbiddenAncestors, p, false)
}
