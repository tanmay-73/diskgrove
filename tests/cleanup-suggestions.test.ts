import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CleanupProgress } from '../src/shared/types'

const trashMock = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('electron', () => ({ shell: { trashItem: trashMock } }))

import { CleanupCatalog, type CleanupRule } from '../src/main/cleanup'
import {
  chromiumProfileCaches,
  dedupePaths,
  existingDirs,
  firefoxProfileCaches,
  isSafeTrashTarget,
  materializeRules,
  resolveExistingDir,
  steamShaderRules
} from '../src/main/cleanup-common'
import { linuxProtectedRoots, linuxStaticRules } from '../src/main/cleanup-linux'
import { macProtectedRoots, macStaticRules } from '../src/main/cleanup-macos'
import { parseWindowsQuery, windowsProtectedRoots, windowsStaticRules } from '../src/main/cleanup-windows'
import { measureFolder } from '../src/main/disk-usage'
import { Scanner } from '../src/main/scanner'
import { asCleanupId, asCleanupIdList } from '../src/main/validate'

const WIN_ENV: NodeJS.ProcessEnv = {
  SystemDrive: 'C:',
  SystemRoot: 'C:\\Windows',
  ProgramFiles: 'C:\\Program Files',
  ProgramW6432: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  ProgramData: 'C:\\ProgramData',
  USERPROFILE: 'C:\\Users\\Ada',
  LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
  APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming',
  TEMP: 'C:\\Users\\Ada\\AppData\\Local\\Temp',
  TMP: 'C:\\Users\\Ada\\AppData\\Local\\Temp'
}

const SID = 'S-1-5-21-1-2-3-1001'

describe('Windows cleanup rules', () => {
  it('builds Recycle Bin, temp, browser, npm, pip and Steam defaults with reveal-only safety', () => {
    const { rules, chromiumBrowsers, firefoxProfilesDir, steamDefaultRoots } = windowsStaticRules(
      WIN_ENV,
      ['C:\\', 'D:\\'],
      SID
    )
    const byId = new Map(rules.map((r) => [r.ruleId, r]))

    expect(byId.get('win-recycle-bin')).toMatchObject({
      category: 'trash',
      canTrash: false,
      reveal: 'recycle-bin',
      ignoreRootFiles: ['desktop.ini'],
      paths: [`C:\\$Recycle.Bin\\${SID}`, `D:\\$Recycle.Bin\\${SID}`]
    })
    expect(byId.get('win-user-temp')).toMatchObject({
      category: 'temp',
      canTrash: false,
      paths: ['C:\\Users\\Ada\\AppData\\Local\\Temp']
    })
    expect(byId.get('win-system-temp')).toMatchObject({
      category: 'temp',
      canTrash: false,
      paths: ['C:\\Windows\\Temp']
    })
    expect(byId.get('win-npm-cache')).toMatchObject({
      category: 'package',
      canTrash: true,
      // Never the whole folder: _npx holds packages that running npx tools use.
      paths: [
        'C:\\Users\\Ada\\AppData\\Local\\npm-cache\\_cacache',
        'C:\\Users\\Ada\\AppData\\Local\\npm-cache\\_logs',
        'C:\\Users\\Ada\\AppData\\Roaming\\npm-cache\\_cacache',
        'C:\\Users\\Ada\\AppData\\Roaming\\npm-cache\\_logs'
      ]
    })
    expect(byId.get('win-pip-cache')).toMatchObject({
      category: 'package',
      canTrash: true,
      paths: ['C:\\Users\\Ada\\AppData\\Local\\pip\\Cache']
    })
    expect(chromiumBrowsers.map((b) => b.ruleId)).toEqual([
      'win-chrome-cache',
      'win-edge-cache',
      'win-brave-cache',
      'win-vivaldi-cache'
    ])
    expect(firefoxProfilesDir).toBe('C:\\Users\\Ada\\AppData\\Local\\Mozilla\\Firefox\\Profiles')
    expect(steamDefaultRoots).toEqual(['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'])
  })

  it('lists no Recycle Bin without the user SID, so other accounts are never counted', () => {
    const { rules } = windowsStaticRules(WIN_ENV, ['C:\\'], null)
    expect(rules.some((r) => r.category === 'trash')).toBe(false)
  })

  it('reads the SID and Steam folders and drops anything that is not a plain SID', () => {
    const query = (value: unknown) => parseWindowsQuery(`\uFEFF${JSON.stringify(value)}`)
    expect(query({ Sid: SID, Steam: ['c:/games/steam', 42] })).toEqual({
      userSid: SID,
      steamRoots: ['c:\\games\\steam']
    })
    expect(query({ Sid: SID, Steam: 'D:\\Steam' }).steamRoots).toEqual(['D:\\Steam'])
    for (const bad of ['', 'S-1', `${SID}\\..\\..`, '..\\Users', 5, null]) {
      expect(query({ Sid: bad, Steam: [] })).toEqual({ userSid: null, steamRoots: [] })
    }
    expect(parseWindowsQuery('')).toEqual({ userSid: null, steamRoots: [] })
  })

  it('makes custom cache env overrides reveal-only so personal or project folders are never movable', () => {
    const custom = windowsStaticRules(
      {
        ...WIN_ENV,
        npm_config_cache: 'C:\\Program Files\\Git',
        PIP_CACHE_DIR: 'C:\\Users\\Ada\\Documents'
      },
      ['C:\\'],
      SID
    )
    expect(custom.rules.find((r) => r.ruleId === 'win-npm-cache')).toMatchObject({
      paths: ['C:\\Program Files\\Git'],
      canTrash: false
    })
    expect(custom.rules.find((r) => r.ruleId === 'win-pip-cache')).toMatchObject({
      paths: ['C:\\Users\\Ada\\Documents'],
      canTrash: false
    })

    const arbitrary = windowsStaticRules({ ...WIN_ENV, PIP_CACHE_DIR: 'D:\\Projects' }, ['C:\\'], SID)
    expect(arbitrary.rules.find((r) => r.ruleId === 'win-pip-cache')).toMatchObject({
      paths: ['D:\\Projects'],
      canTrash: false
    })

    // Pointing at the OS default path keeps it movable.
    const sameAsDefault = windowsStaticRules(
      { ...WIN_ENV, PIP_CACHE_DIR: 'c:\\users\\ada\\appdata\\local\\pip\\cache\\' },
      ['C:\\'],
      SID
    )
    expect(sameAsDefault.rules.find((r) => r.ruleId === 'win-pip-cache')).toMatchObject({
      paths: ['C:\\Users\\Ada\\AppData\\Local\\pip\\Cache'],
      canTrash: true
    })
  })
})

describe('macOS cleanup rules', () => {
  it('covers Trash, temp, browsers, npm, pip, Homebrew and Steam, with custom overrides reveal-only', () => {
    const defaults = macStaticRules('/Users/ada', { TMPDIR: '/var/folders/xx/abc/T/' })
    const byId = new Map(defaults.rules.map((r) => [r.ruleId, r]))

    expect(byId.get('mac-trash')).toMatchObject({ category: 'trash', canTrash: false, paths: ['/Users/ada/.Trash'] })
    expect(byId.get('mac-user-temp')).toMatchObject({ category: 'temp', canTrash: false })
    expect(byId.get('mac-system-temp')).toMatchObject({ category: 'temp', canTrash: false, paths: ['/private/tmp'] })
    expect(byId.get('mac-chrome-cache')).toMatchObject({
      category: 'browser',
      canTrash: true,
      paths: ['/Users/ada/Library/Caches/Google/Chrome']
    })
    expect(byId.get('mac-safari-cache')).toMatchObject({
      category: 'browser',
      canTrash: true,
      paths: ['/Users/ada/Library/Caches/com.apple.Safari']
    })
    expect(byId.get('mac-npm-cache')).toMatchObject({
      category: 'package',
      canTrash: true,
      paths: ['/Users/ada/.npm/_cacache', '/Users/ada/.npm/_logs']
    })
    expect(byId.get('mac-pip-cache')).toMatchObject({
      category: 'package',
      canTrash: true,
      paths: ['/Users/ada/Library/Caches/pip']
    })
    expect(byId.get('mac-homebrew-cache')).toMatchObject({
      category: 'package',
      canTrash: true,
      paths: ['/Users/ada/Library/Caches/Homebrew']
    })
    expect(defaults.steamRoots).toEqual(['/Users/ada/Library/Application Support/Steam'])

    // Any custom override (even under a user folder) is strictly reveal-only.
    const custom = macStaticRules('/Users/ada', {
      PIP_CACHE_DIR: '/Users/ada/Documents',
      npm_config_cache: '/Users/ada/Projects',
      HOMEBREW_CACHE: '/Users/ada/Caches/brew'
    })
    expect(custom.rules.find((r) => r.ruleId === 'mac-pip-cache')).toMatchObject({
      paths: ['/Users/ada/Documents'],
      canTrash: false
    })
    expect(custom.rules.find((r) => r.ruleId === 'mac-npm-cache')).toMatchObject({
      paths: ['/Users/ada/Projects'],
      canTrash: false
    })
    expect(custom.rules.find((r) => r.ruleId === 'mac-homebrew-cache')).toMatchObject({
      paths: ['/Users/ada/Caches/brew'],
      canTrash: false
    })
  })
})

describe('Linux cleanup rules', () => {
  it('covers Trash, temp, browsers, npm, pip, Homebrew, apt and Steam, skipping nested TMPDIR', () => {
    const { rules, steamRoots } = linuxStaticRules('/home/ada', {
      XDG_CACHE_HOME: '/home/ada/.xdg-cache',
      XDG_DATA_HOME: '/home/ada/.xdg-data',
      TMPDIR: '/home/ada/tmp'
    })
    const byId = new Map(rules.map((r) => [r.ruleId, r]))

    expect(byId.get('linux-trash')).toMatchObject({
      category: 'trash',
      canTrash: false,
      paths: ['/home/ada/.xdg-data/Trash/files']
    })
    expect(byId.get('linux-tmp')).toMatchObject({ category: 'temp', canTrash: false, paths: ['/tmp'] })
    expect(byId.get('linux-var-tmp')).toMatchObject({ category: 'temp', canTrash: false, paths: ['/var/tmp'] })
    expect(byId.get('linux-user-tmpdir')).toMatchObject({ category: 'temp', canTrash: false, paths: ['/home/ada/tmp'] })
    expect(byId.get('linux-apt-cache')).toMatchObject({
      category: 'package',
      canTrash: false,
      paths: ['/var/cache/apt/archives']
    })
    expect(byId.get('linux-pip-cache')).toMatchObject({
      category: 'package',
      canTrash: false,
      paths: ['/home/ada/.xdg-cache/pip']
    })
    expect(byId.get('linux-homebrew-cache')).toMatchObject({
      category: 'package',
      canTrash: false,
      paths: ['/home/ada/.xdg-cache/Homebrew']
    })
    // Only the part under the custom cache home is reveal-only.
    expect(byId.get('linux-firefox-cache-custom')).toMatchObject({
      canTrash: false,
      paths: ['/home/ada/.xdg-cache/mozilla/firefox']
    })
    expect(byId.get('linux-firefox-cache')).toMatchObject({
      canTrash: true,
      paths: ['/home/ada/.var/app/org.mozilla.firefox/cache', '/home/ada/snap/firefox/common/.cache/mozilla/firefox']
    })
    expect(steamRoots).toContain('/home/ada/.xdg-data/Steam')

    // A TMPDIR inside /tmp or /var/tmp is already covered and must not be counted twice.
    expect(linuxStaticRules('/home/ada', { TMPDIR: '/tmp/user-1000' }).rules.map((r) => r.ruleId)).not.toContain(
      'linux-user-tmpdir'
    )
    expect(linuxStaticRules('/home/ada', { TMPDIR: '/var/tmp/session' }).rules.map((r) => r.ruleId)).not.toContain(
      'linux-user-tmpdir'
    )

    // Custom overrides are reveal-only on Linux too.
    const custom = linuxStaticRules('/home/ada', { PIP_CACHE_DIR: '/home/ada/Documents' })
    expect(custom.rules.find((r) => r.ruleId === 'linux-pip-cache')).toMatchObject({
      paths: ['/home/ada/Documents'],
      canTrash: false
    })
  })

  it('never makes a folder movable because XDG_CACHE_HOME names it', () => {
    for (const cacheHome of ['/home/ada', '/home/ada/.config', '/home/ada/.mozilla', '/', '/mnt/data/']) {
      const { rules } = linuxStaticRules('/home/ada', { XDG_CACHE_HOME: cacheHome })
      const movable = rules.filter((r) => r.canTrash).flatMap((r) => r.paths)
      expect(movable.length).toBeGreaterThan(0)
      for (const folder of movable) expect(folder).toMatch(/^\/home\/ada\/(\.npm|\.var\/app|snap)\//)
    }

    // A browser's real profile is not listed as its cache at all.
    const shared = linuxStaticRules('/home/ada', { XDG_CACHE_HOME: '/home/ada/.config' })
    expect(shared.rules.flatMap((r) => r.paths)).not.toContain('/home/ada/.config/google-chrome')

    // Naming the default folder keeps its caches movable.
    for (const env of [{}, { XDG_CACHE_HOME: '/home/ada/.cache/' }, { XDG_CACHE_HOME: 'relative' }]) {
      const { rules } = linuxStaticRules('/home/ada', env)
      expect(rules.some((r) => r.ruleId.endsWith('-custom'))).toBe(false)
      expect(rules.find((r) => r.ruleId === 'linux-chrome-cache')).toMatchObject({
        canTrash: true,
        paths: ['/home/ada/.cache/google-chrome', '/home/ada/.var/app/com.google.Chrome/cache']
      })
      expect(rules.find((r) => r.ruleId === 'linux-pip-cache')).toMatchObject({
        canTrash: true,
        paths: ['/home/ada/.cache/pip']
      })
    }
  })

  it('protects browser profiles, what they hold and the folders above them', () => {
    const { protectedRoots, forbiddenAncestors } = linuxProtectedRoots('/home/ada', {
      XDG_CONFIG_HOME: '/home/ada/settings/'
    })
    const safe = (target: string) => isSafeTrashTarget(target, protectedRoots, forbiddenAncestors, path.posix, false)
    for (const bad of [
      '/home/ada/.config/google-chrome',
      '/home/ada/.config/google-chrome/Default',
      '/home/ada/.config/BraveSoftware/Brave-Browser',
      '/home/ada/settings/chromium/Default',
      '/home/ada/.mozilla/firefox',
      '/home/ada/snap/firefox/common',
      '/home/ada/snap/firefox/common/.mozilla/firefox',
      '/home/ada/.var/app/com.google.Chrome',
      '/home/ada/.var/app/com.google.Chrome/config/google-chrome'
    ]) {
      expect(safe(bad), bad).toBe(false)
    }
    // Every default cache stays movable.
    for (const rule of linuxStaticRules('/home/ada', {}).rules.filter((r) => r.canTrash)) {
      for (const folder of rule.paths) expect(safe(folder), folder).toBe(true)
    }
  })
})

describe('cleanup path safety helpers', () => {
  it('deduplicates paths in input order and removes nested children', () => {
    expect(
      dedupePaths(
        ['C:\\Caches\\npm\\', 'c:\\caches\\npm', 'C:\\Caches\\npm\\_cacache', 'C:\\Caches\\pip'],
        path.win32,
        true
      )
    ).toEqual(['C:\\Caches\\npm', 'C:\\Caches\\pip'])
    expect(dedupePaths(['/a/b', '/a/b/c', '/a/B'], path.posix, false)).toEqual(['/a/b', '/a/B'])
  })

  it('blocks drive roots, protected folders, their ancestors and Program Files / system trees from trashing', () => {
    const win = windowsProtectedRoots(WIN_ENV)
    for (const bad of [
      'C:\\',
      'C:\\Users',
      'C:\\Users\\Ada',
      'C:\\Users\\Ada\\AppData\\Local',
      'C:\\Users\\Ada\\AppData\\Local\\npm-cache',
      'C:\\Users\\Ada\\AppData\\Local\\Google\\Chrome\\User Data',
      'C:\\Windows',
      'C:\\Windows\\Temp',
      'C:\\Program Files\\Git',
      'C:\\Program Files (x86)\\Tool',
      'C:\\ProgramData\\Vendor',
      'relative\\cache',
      'C:\\bad\0path'
    ]) {
      expect(isSafeTrashTarget(bad, win.protectedRoots, win.forbiddenAncestors, path.win32, true)).toBe(false)
    }
    expect(
      isSafeTrashTarget(
        'C:\\Users\\Ada\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cache',
        win.protectedRoots,
        win.forbiddenAncestors,
        path.win32,
        true
      )
    ).toBe(true)

    const mac = macProtectedRoots('/Users/ada')
    expect(
      isSafeTrashTarget('/Users/ada/Library/Caches', mac.protectedRoots, mac.forbiddenAncestors, path.posix, true)
    ).toBe(false)
    expect(
      isSafeTrashTarget('/Users/ada/Library/Caches/pip', mac.protectedRoots, mac.forbiddenAncestors, path.posix, true)
    ).toBe(true)

    const linux = linuxProtectedRoots('/home/ada', {})
    expect(
      isSafeTrashTarget('/var/cache/apt/archives', linux.protectedRoots, linux.forbiddenAncestors, path.posix, false)
    ).toBe(false)
    expect(
      isSafeTrashTarget('/home/ada/.cache/pip', linux.protectedRoots, linux.forbiddenAncestors, path.posix, false)
    ).toBe(true)
  })
})

let fixture: string

beforeAll(async () => {
  fixture = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'diskgrove-cleanup-test-'))
})

afterAll(async () => {
  if (
    path.dirname(fixture) !== (await fs.realpath(os.tmpdir())) ||
    !path.basename(fixture).startsWith('diskgrove-cleanup-test-')
  ) {
    throw new Error('Unexpected fixture path')
  }
  await fs.rm(fixture, { recursive: true, force: true })
})

beforeEach(() => {
  vi.restoreAllMocks()
  trashMock.mockReset()
  trashMock.mockResolvedValue(undefined)
})

async function makeTree(name: string, files: Record<string, number>): Promise<string> {
  const folder = path.join(fixture, name)
  await fs.mkdir(folder, { recursive: true })
  for (const [rel, size] of Object.entries(files)) {
    const file = path.join(folder, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, Buffer.alloc(size, 1))
  }
  return folder
}

describe('profile caches, Steam shaders, deterministic order and realpath safety', () => {
  it('finds only cache folders in Chromium and Firefox profiles and skips symlinks', async () => {
    const chrome = await makeTree('chrome-user-data', {
      'Default/Cache/data_0': 100,
      'Default/Code Cache/js.bin': 50,
      'Default/Bookmarks': 20,
      'Profile 1/GPUCache/index': 30,
      'GrShaderCache/shader.bin': 40
    })
    const chromeCaches = await chromiumProfileCaches(chrome, path)
    expect(chromeCaches).toContain(path.join(chrome, 'Default', 'Cache'))
    expect(chromeCaches).toContain(path.join(chrome, 'Default', 'Code Cache'))
    expect(chromeCaches).toContain(path.join(chrome, 'Profile 1', 'GPUCache'))
    expect(chromeCaches).toContain(path.join(chrome, 'GrShaderCache'))
    expect(chromeCaches.some((c) => c.endsWith('Bookmarks'))).toBe(false)

    const firefox = await makeTree('firefox-profiles', {
      'abcd.default-release/cache2/entries/a': 64,
      'abcd.default-release/startupCache/b': 32
    })
    const ffCaches = await firefoxProfileCaches(firefox, path)
    expect(ffCaches).toContain(path.join(firefox, 'abcd.default-release', 'cache2'))
    expect(ffCaches).toContain(path.join(firefox, 'abcd.default-release', 'startupCache'))

    const target = await makeTree('link-target', { 'keep.txt': 10 })
    const link = path.join(fixture, 'linked-cache')
    await fs.symlink(target, link, 'junction')
    expect(await resolveExistingDir(link, path)).toBeNull()
    expect(await resolveExistingDir(target, path)).toBe(target)
  })

  it('preserves exact input order in existingDirs even when checks finish out of order', async () => {
    const dirs = await Promise.all(Array.from({ length: 8 }, (_, i) => makeTree(`order-${i}`, { 'a.bin': 10 })))
    const realLstat = fs.lstat.bind(fs)
    vi.spyOn(fs, 'lstat').mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
      const target = String(args[0])
      const match = /order-(\d+)$/.exec(target)
      // Reverse completion order: earlier items finish slower than later items.
      if (match) await new Promise((r) => setTimeout(r, (8 - Number(match[1])) * 4))
      return realLstat(...args)
    })
    const first = await existingDirs(dirs, path, process.platform !== 'linux')
    const second = await existingDirs(dirs, path, process.platform !== 'linux')
    expect(first).toEqual(dirs)
    expect(second).toEqual(dirs)
  })

  it('deduplicates aliased real paths and compares protected roots by real path', async () => {
    const realHome = await makeTree('real-home', { 'sub/a.bin': 10 })
    const linkedHome = path.join(fixture, 'linked-home')
    await fs.symlink(realHome, linkedHome, 'junction')

    // Accessing real-home/sub through both realHome and linkedHome collapses to one real path.
    const collapsed = await existingDirs(
      [path.join(realHome, 'sub'), path.join(linkedHome, 'sub')],
      path,
      process.platform !== 'linux'
    )
    expect(collapsed).toEqual([path.join(realHome, 'sub')])

    // A rule targeting realHome/sub via linkedHome must still be blocked when realHome/sub is protected.
    const materialized = await materializeRules(
      [
        {
          ruleId: 'aliased-protected',
          name: 'Aliased',
          category: 'package',
          description: '',
          paths: [path.join(linkedHome, 'sub')],
          canTrash: true,
          hint: ''
        }
      ],
      [path.join(realHome, 'sub')],
      [],
      path,
      process.platform !== 'linux'
    )
    expect(materialized).toEqual([])
  })

  it('discovers Steam shader caches across library folders from libraryfolders.vdf', async () => {
    const mainSteam = await makeTree('steam-main', { 'steamapps/shadercache/123/a.bin': 500 })
    const secondLib = await makeTree('steam-lib-2', { 'steamapps/shadercache/456/b.bin': 900 })
    await fs.writeFile(
      path.join(mainSteam, 'steamapps', 'libraryfolders.vdf'),
      `"libraryfolders" { "0" { "path" ${JSON.stringify(mainSteam)} } "1" { "path" ${JSON.stringify(secondLib)} } }`
    )
    const rules = await steamShaderRules([mainSteam], path, process.platform !== 'linux')
    expect(rules).toHaveLength(2)
    expect(rules.every((r) => r.category === 'game' && r.canTrash)).toBe(true)
    expect(rules.map((r) => r.paths[0]).sort()).toEqual(
      [path.join(mainSteam, 'steamapps', 'shadercache'), path.join(secondLib, 'steamapps', 'shadercache')].sort()
    )
  })

  it('skips cross-device mounted directories when measuring with sameDevice enabled', async () => {
    const tempRoot = await makeTree('temp-same-dev', {
      'local.tmp': 1000,
      'mounted-appimage/huge.bin': 9000
    })
    const mounted = path.join(tempRoot, 'mounted-appimage')
    const realLstat = fs.lstat.bind(fs)
    vi.spyOn(fs, 'lstat').mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
      const stats = await realLstat(...args)
      if (String(args[0]).endsWith(mounted)) {
        return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { dev: Number(stats.dev) + 999 })
      }
      return stats
    })

    const withMounts = await measureFolder(tempRoot, () => false)
    const sameDevOnly = await measureFolder(tempRoot, () => false, { sameDevice: true })
    expect(withMounts?.bytes).toBe(10000)
    expect(sameDevOnly?.bytes).toBe(1000)
  })
})

describe('CleanupCatalog', () => {
  it('measures suggestions, drops empty caches, caches results and refuses trashing reveal-only rules', async () => {
    const pipDir = await makeTree('cat-pip', { 'wheel.whl': 3000 })
    const npmDir = await makeTree('cat-npm', { 'pkg.tgz': 1200 })
    const trashDir = await makeTree('cat-trash', { 'old.zip': 5000 })
    const emptyDir = await makeTree('cat-empty', {})

    const rules: CleanupRule[] = [
      {
        ruleId: 'trash',
        name: 'Trash',
        category: 'trash',
        description: 'Trash folder',
        paths: [trashDir],
        canTrash: false,
        hint: 'Empty Trash yourself'
      },
      {
        ruleId: 'pip',
        name: 'pip cache',
        category: 'package',
        description: 'pip',
        paths: [pipDir],
        canTrash: true,
        hint: 'Safe'
      },
      {
        ruleId: 'npm',
        name: 'npm cache',
        category: 'package',
        description: 'npm',
        paths: [npmDir],
        canTrash: true,
        hint: 'Safe'
      },
      {
        ruleId: 'empty',
        name: 'Empty cache',
        category: 'browser',
        description: 'empty',
        paths: [emptyDir],
        canTrash: true,
        hint: 'Safe'
      }
    ]

    const events: CleanupProgress[] = []
    const catalog = new CleanupCatalog(async () => rules)
    catalog.onProgress = (p) => events.push(p)

    const result = await catalog.list(false)
    expect(result.cancelled).toBe(false)
    expect(result.suggestions.map((s) => s.name)).toEqual(['Trash', 'pip cache', 'npm cache'])
    expect(result.suggestions.map((s) => s.size)).toEqual([5000, 3000, 1200])
    expect(result.suggestions.map((s) => s.movable)).toEqual([false, true, true])
    expect(result.suggestions.every((s) => /^[0-9a-f]{16}$/.test(s.id))).toBe(true)
    expect(events[0]).toMatchObject({ phase: 'listing', suggestions: [] })
    expect(events.at(-1)).toMatchObject({ phase: 'done', suggestions: result.suggestions })

    // Cached until refresh=true.
    expect((await catalog.list(false)).suggestions).toBe(result.suggestions)

    const trashItem = result.suggestions.find((s) => s.name === 'Trash')!
    const pipItem = result.suggestions.find((s) => s.name === 'pip cache')!
    expect(catalog.locationOf(trashItem.id)).toBe(trashDir)
    expect(catalog.locationOf('0'.repeat(16))).toBeNull()

    const confirm = vi.fn(async () => true)
    await expect(catalog.trash([trashItem.id], confirm)).rejects.toThrow('only be revealed')
    await expect(catalog.trash(['0'.repeat(16)], confirm)).rejects.toThrow('no longer in the list')
    expect(confirm).not.toHaveBeenCalled()

    // Confirm trashing pip cache removes it via shell.trashItem and updates the cached list.
    const outcome = await catalog.trash([pipItem.id], confirm)
    expect(confirm).toHaveBeenCalledWith([pipDir])
    expect(outcome).toEqual({ mode: 'trash', deleted: [pipDir], failed: [] })
    expect(trashMock).toHaveBeenCalledWith(pipDir)
    expect((await catalog.list(false)).suggestions.map((s) => s.name)).toEqual(['Trash', 'npm cache'])
  })

  it('blocks list() and trash() from overlapping in either direction and snapshots targets before confirm', async () => {
    const dirA = await makeTree('overlap-a', { 'a.bin': 500 })
    const dirB = await makeTree('overlap-b', { 'b.bin': 600 })
    let releaseDiscover!: () => void
    let blockDiscover = false
    const catalog = new CleanupCatalog(async () => {
      if (blockDiscover) {
        await new Promise<void>((resolve) => {
          releaseDiscover = resolve
        })
      }
      return [
        {
          ruleId: 'a',
          name: 'Cache A',
          category: 'package',
          description: '',
          paths: [dirA],
          canTrash: true,
          hint: ''
        },
        {
          ruleId: 'b',
          name: 'Cache B',
          category: 'package',
          description: '',
          paths: [dirB],
          canTrash: true,
          hint: ''
        }
      ]
    })

    const initial = await catalog.list(false)
    const itemA = initial.suggestions.find((s) => s.name === 'Cache A')!

    // 1. While confirmation dialog is open, list(true) is rejected, the last list can still be shown
    // and the confirmed folder still moves.
    let resolveConfirm!: (ok: boolean) => void
    const trashPromise = catalog.trash(
      [itemA.id],
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve
        })
    )
    await expect(catalog.list(true)).rejects.toThrow('Wait for cleanup to finish')
    expect(await catalog.list(false)).toBe(initial)
    resolveConfirm(true)
    const outcome = await trashPromise
    expect(outcome).toEqual({ mode: 'trash', deleted: [dirA], failed: [] })
    expect(trashMock).toHaveBeenCalledWith(dirA)

    // 2. While list(true) is in flight, trash() is rejected before confirmation opens.
    blockDiscover = true
    const refreshPromise = catalog.list(true)
    const confirmDuringList = vi.fn(async () => true)
    const itemB = initial.suggestions.find((s) => s.name === 'Cache B')!
    await expect(catalog.trash([itemB.id], confirmDuringList)).rejects.toThrow('finish measuring')
    expect(confirmDuringList).not.toHaveBeenCalled()
    releaseDiscover()
    await refreshPromise
  })

  it('shows the largest folder of a suggestion, also after some of its folders were moved', async () => {
    const small = await makeTree('largest-small', { 'a.bin': 10 })
    const big = await makeTree('largest-big', { 'b.bin': 900 })
    const medium = await makeTree('largest-medium', { 'c.bin': 300 })
    for (const canTrash of [true, false]) {
      const catalog = new CleanupCatalog(async () => [
        {
          ruleId: 'browser',
          name: 'Browser cache',
          category: 'browser',
          description: '',
          paths: [small, big, medium],
          location: small,
          canTrash,
          hint: ''
        }
      ])
      const [item] = (await catalog.list(false)).suggestions
      expect(item.location).toBe(big)
      expect(catalog.locationOf(item.id)).toBe(big)
      if (!canTrash) continue

      // Only the largest folder moves; the other two fail and stay listed.
      trashMock.mockImplementation(async (...args: unknown[]) => {
        if (args[0] !== big) throw new Error('EBUSY')
      })
      try {
        const outcome = await catalog.trash([item.id], async () => true)
        expect(outcome.deleted).toEqual([big])
      } finally {
        trashMock.mockImplementation(async () => undefined)
      }
      expect(catalog.locationOf(item.id)).toBe(medium)
    }
  })

  it('drops a Recycle Bin that holds only desktop.ini, and counts everything else in it', async () => {
    const bin = await makeTree('recycle-bin', { 'desktop.ini': 129 })
    const catalog = new CleanupCatalog(async () => [
      {
        ruleId: 'bin',
        name: 'Recycle Bin',
        category: 'trash',
        description: '',
        paths: [bin],
        reveal: 'recycle-bin',
        ignoreRootFiles: ['desktop.ini'],
        canTrash: false,
        hint: ''
      }
    ])
    expect((await catalog.list(false)).suggestions).toEqual([])

    // A deleted folder keeps its own desktop.ini, which takes space like any other file.
    await makeTree('recycle-bin', { '$RABC.txt': 500, '$RDEF/desktop.ini': 40 })
    const [item] = (await catalog.list(true)).suggestions
    expect(item).toMatchObject({ size: 540, files: 2, partial: false, movable: false })
    expect(catalog.isRecycleBin(item.id)).toBe(true)
    expect(catalog.isRecycleBin('0'.repeat(16))).toBe(false)
  })

  describe('the Trash row after a move', () => {
    /** A catalog with one cache and a Trash that, like the real one, is listed only while its folder exists. */
    async function withTrash(name: string, trashFiles: Record<string, number> | null) {
      const cache = await makeTree(`${name}-cache`, { 'a.bin': 700 })
      const bin = path.join(path.dirname(cache), `${name}-bin`)
      if (trashFiles) await makeTree(`${name}-bin`, trashFiles)
      const base = { description: '', hint: '' }
      const discover = vi.fn(async (): Promise<CleanupRule[]> => [
        ...((await resolveExistingDir(bin))
          ? [{ ...base, ruleId: 'bin', name: 'Trash', category: 'trash' as const, paths: [bin], canTrash: false }]
          : []),
        { ...base, ruleId: 'cache', name: 'Cache', category: 'package', paths: [cache], canTrash: true }
      ])
      const catalog = new CleanupCatalog(discover)
      const events: CleanupProgress[] = []
      catalog.onProgress = (p) => events.push(p)
      const move = async () => {
        trashMock.mockImplementationOnce(async () => {
          await fs.mkdir(bin, { recursive: true })
          await fs.rename(cache, path.join(bin, 'moved'))
        })
        const { suggestions } = await catalog.list(false)
        return catalog.trash([suggestions.find((s) => s.name === 'Cache')!.id], async () => true)
      }
      return { catalog, cache, discover, events, move }
    }

    it.each([
      ['already had a row', 'bin-row', { 'old.zip': 500 }, 1200],
      ['was empty', 'bin-empty', {}, 700],
      ['did not exist yet', 'bin-missing', null, 700]
    ])('counts what was moved when Trash %s', async (_case, name, trashFiles, size) => {
      const { catalog, cache, events, move } = await withTrash(name, trashFiles)
      expect(await move()).toEqual({ mode: 'trash', deleted: [cache], failed: [] })
      const { suggestions } = await catalog.list(false)
      expect(suggestions).toMatchObject([{ name: 'Trash', size, sizeKind: 'measured', movable: false }])
      expect(events.at(-1)).toMatchObject({ phase: 'done', suggestions })
      expect(catalog.locationOf(suggestions[0].id)).not.toBeNull()
    })

    it('still reports the move, and remeasures the Trash it knew, when looking for Trash again fails', async () => {
      const { catalog, cache, discover, move } = await withTrash('bin-fails', { 'old.zip': 500 })
      await catalog.list(false)
      discover.mockRejectedValueOnce(new Error('discovery failed'))
      expect(await move()).toEqual({ mode: 'trash', deleted: [cache], failed: [] })
      expect((await catalog.list(false)).suggestions).toMatchObject([{ name: 'Trash', size: 1200 }])
    })

    it('does not look for Trash again when nothing was moved', async () => {
      const { catalog, discover } = await withTrash('bin-unmoved', { 'old.zip': 500 })
      const { suggestions } = await catalog.list(false)
      trashMock.mockRejectedValueOnce(new Error('EBUSY'))
      await catalog.trash([suggestions.find((s) => s.name === 'Cache')!.id], async () => true)
      expect(discover).toHaveBeenCalledTimes(1)
      expect((await catalog.list(false)).suggestions.map((s) => s.size)).toEqual([700, 500])
    })
  })

  it('does not leave a row stuck on Measuring after Stop followed by a failed move', async () => {
    const dirGood = await makeTree('stop-good', { 'a.bin': 700 })
    const dirSlow = await makeTree('stop-slow', { 'b.bin': 800 })
    const realReaddir = fs.readdir.bind(fs)
    let holdSlow = true
    let releaseSlow!: () => void
    const catalog = new CleanupCatalog(async () => [
      {
        ruleId: 'good',
        name: 'Good cache',
        category: 'package',
        description: '',
        paths: [dirGood],
        canTrash: true,
        hint: ''
      },
      {
        ruleId: 'slow',
        name: 'Slow cache',
        category: 'package',
        description: '',
        paths: [dirSlow],
        canTrash: true,
        hint: ''
      }
    ])

    let sawSlow!: () => void
    const slowReached = new Promise<void>((resolve) => {
      sawSlow = resolve
    })
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
      if (holdSlow && String(args[0]).endsWith(dirSlow)) {
        sawSlow()
        await new Promise<void>((resolve) => {
          releaseSlow = resolve
        })
      }
      return realReaddir(...args)
    })

    const run = catalog.list(true)
    await slowReached
    // Wait briefly for dirGood to finish measuring, then stop the run while dirSlow is still running.
    await new Promise((r) => setTimeout(r, 40))
    catalog.cancel()
    holdSlow = false
    releaseSlow()
    const stopped = await run
    spy.mockRestore()

    expect(stopped.cancelled).toBe(true)
    const good = stopped.suggestions.find((s) => s.name === 'Good cache')!
    expect(good).toMatchObject({ sizeKind: 'measured', size: 700, movable: true })

    // Simulate shell.trashItem failing (e.g. file in use): row must re-measure cleanly, never stick on pending.
    trashMock.mockRejectedValueOnce(new Error('EBUSY: resource busy'))
    const res = await catalog.trash([good.id], async () => true)
    expect(res.failed).toHaveLength(1)
    const after = (await catalog.list(false)).suggestions.find((s) => s.name === 'Good cache')!
    expect(after).toMatchObject({ sizeKind: 'measured', size: 700, movable: true })
  })

  it('drops measured empty caches even when stopped early and marks unmeasured rows non-movable', async () => {
    const emptyDir = await makeTree('stop-empty', {})
    const fullDir = await makeTree('stop-full', { 'x.bin': 500 })
    const slowDir = await makeTree('stop-unmeasured', { 'y.bin': 500 })
    const realReaddir = fs.readdir.bind(fs)
    let releaseSlow!: () => void
    let sawSlow!: () => void
    const slowReached = new Promise<void>((resolve) => {
      sawSlow = resolve
    })
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]).endsWith(slowDir)) {
        sawSlow()
        await new Promise<void>((resolve) => {
          releaseSlow = resolve
        })
      }
      return realReaddir(...args)
    })

    const catalog = new CleanupCatalog(async () => [
      {
        ruleId: 'empty',
        name: 'Empty cache',
        category: 'browser',
        description: '',
        paths: [emptyDir],
        canTrash: true,
        hint: ''
      },
      {
        ruleId: 'full',
        name: 'Full cache',
        category: 'browser',
        description: '',
        paths: [fullDir],
        canTrash: true,
        hint: ''
      },
      {
        ruleId: 'slow',
        name: 'Slow cache',
        category: 'browser',
        description: '',
        paths: [slowDir],
        canTrash: true,
        hint: ''
      }
    ])

    const run = catalog.list(true)
    await slowReached
    await new Promise((r) => setTimeout(r, 40))
    catalog.cancel()
    releaseSlow()
    const res = await run
    spy.mockRestore()

    expect(res.cancelled).toBe(true)
    // Measured empty row must be dropped so it can never poison "Select all movable".
    expect(res.suggestions.find((s) => s.name === 'Empty cache')).toBeUndefined()
    expect(res.suggestions.find((s) => s.name === 'Slow cache')).toMatchObject({
      sizeKind: 'unknown',
      movable: false
    })
    const movableIds = res.suggestions.filter((s) => s.movable).map((s) => s.id)
    expect(movableIds).toHaveLength(1)
    const outcome = await catalog.trash(movableIds, async () => true)
    expect(outcome).toEqual({ mode: 'trash', deleted: [fullDir], failed: [] })
  })

  it('refuses to trash a cache folder that was replaced by a symlink after listing', async () => {
    const cacheDir = await makeTree('swap-cache', { 'a.bin': 400 })
    const precious = await makeTree('precious-docs', { 'important.txt': 400 })
    const catalog = new CleanupCatalog(async () => [
      {
        ruleId: 'swap',
        name: 'Swapped cache',
        category: 'browser',
        description: 'cache',
        paths: [cacheDir],
        canTrash: true,
        hint: ''
      }
    ])

    const { suggestions } = await catalog.list(false)
    expect(suggestions).toHaveLength(1)

    // Attacker replaces cacheDir with a symlink/junction to precious docs while confirmation is open.
    await fs.rm(cacheDir, { recursive: true, force: true })
    await fs.symlink(precious, cacheDir, 'junction')

    const outcome = await catalog.trash([suggestions[0].id], async () => true)
    expect(outcome.deleted).toEqual([])
    expect(outcome.failed).toHaveLength(1)
    expect(outcome.failed[0].error).toMatch(/was replaced after it was listed. Refresh the list before continuing.$/)
    expect(trashMock).not.toHaveBeenCalled()
    expect(await fs.readFile(path.join(precious, 'important.txt'))).toHaveLength(400)
  })

  it('joins an in-flight run and marks unmeasured items unknown and non-movable on cancel', async () => {
    const dir = await makeTree('cancel-cache', { 'a.bin': 10 })
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    const catalog = new CleanupCatalog(async () => {
      await ready
      return [
        {
          ruleId: 'slow',
          name: 'Slow cache',
          category: 'package',
          description: 'slow',
          paths: [dir],
          canTrash: true,
          hint: ''
        }
      ]
    })
    const first = catalog.list(false)
    expect(catalog.list(true)).toBe(first)
    catalog.cancel()
    release()
    const { suggestions, cancelled } = await first
    expect(cancelled).toBe(true)
    expect(suggestions[0]).toMatchObject({ name: 'Slow cache', sizeKind: 'unknown', size: null, movable: false })
  })

  it('sends held-back progress while a slow folder is measured, and again to a view that joins', async () => {
    const quickDirs = [await makeTree('progress-a', { 'a.bin': 10 }), await makeTree('progress-b', { 'b.bin': 10 })]
    const slowDir = await makeTree('progress-slow', { 'c.bin': 10 })
    const realReaddir = fs.readdir.bind(fs)
    let releaseSlow!: () => void
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]).endsWith(slowDir)) await slow
      return realReaddir(...args)
    })
    const catalog = new CleanupCatalog(async () =>
      [slowDir, ...quickDirs].map((dir) => ({
        ruleId: dir,
        name: path.basename(dir),
        category: 'package' as const,
        description: '',
        paths: [dir],
        canTrash: true,
        hint: ''
      }))
    )
    const sent: CleanupProgress[] = []
    catalog.onProgress = (p) => sent.push(p)

    const run = catalog.list(true)
    try {
      await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ phase: 'measuring', measured: 2, total: 3 }), 3000)
      expect(sent.at(-1)!.suggestions.filter((s) => s.sizeKind === 'pending')).toHaveLength(1)

      const before = sent.length
      expect(catalog.list(false)).toBe(run)
      expect(sent).toHaveLength(before + 1)
      expect(sent.at(-1)).toMatchObject({ phase: 'measuring', measured: 2, total: 3 })
    } finally {
      releaseSlow()
      await run
      spy.mockRestore()
    }

    // No held-back update may follow the end of the run, or the view would go back to measuring.
    expect(sent.at(-1)!.phase).toBe('done')
    const ended = sent.length
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(sent).toHaveLength(ended)
  })
})

describe('Scanner.forgetDeleted', () => {
  it('prunes externally trashed folders from an open scan and reports when the root itself is removed', async () => {
    const scanRoot = await makeTree('scan-sync', {
      'keep/a.txt': 100,
      'cache/b.bin': 400
    })
    const cacheDir = path.join(scanRoot, 'cache')
    const scanner = new Scanner()
    await scanner.start(scanRoot)
    expect(scanner.getNode(scanRoot)?.size).toBe(500)
    expect(scanner.getNode(cacheDir)?.size).toBe(400)

    expect(scanner.forgetDeleted([cacheDir])).toEqual({ changed: true, rootRemoved: false })
    expect(scanner.getNode(cacheDir)).toBeNull()
    expect(scanner.getNode(scanRoot)?.size).toBe(100)

    expect(scanner.forgetDeleted([scanRoot])).toEqual({ changed: false, rootRemoved: true })
    expect(scanner.getRootPath()).toBe('')
    expect(scanner.getNode(scanRoot)).toBeNull()
    expect(scanner.snapshot()).toMatchObject({ rootPath: '', files: 0, folders: 0, bytes: 0, elapsedMs: 0 })
    expect(scanner.forgetDeleted([scanRoot])).toEqual({ changed: false, rootRemoved: false })
  })
})

it('validates cleanup IDs strictly', () => {
  expect(asCleanupId('0123456789abcdef')).toBe('0123456789abcdef')
  expect(asCleanupIdList(['0123456789abcdef'])).toEqual(['0123456789abcdef'])
  for (const bad of ['', '0123456789ABCDEF', '0123456789abcde', 'C:\\Temp', '../../etc', 42, null]) {
    expect(() => asCleanupId(bad)).toThrow('cleanup id')
  }
  expect(() => asCleanupIdList([])).toThrow('invalid length')
  expect(() => asCleanupIdList('0123456789abcdef')).toThrow('array')
  expect(() => asCleanupIdList(Array(201).fill('0123456789abcdef'))).toThrow('invalid length')
})
