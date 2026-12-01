import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { MEDIA_SCHEME } from '../src/shared/preview'
import type { CleanupRule } from '../src/main/cleanup-common'
import type { CleanupResult, FileChunk, ScanComparison, SnapshotInfo } from '../src/shared/types'

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  userData: '',
  contents: { mainFrame: { url: 'http://localhost:5173/' }, send: vi.fn(), on: vi.fn() },
  prompt: vi.fn(),
  open: vi.fn(async () => ''),
  trash: vi.fn(),
  cleanupRules: [] as CleanupRule[],
  openRecycleBin: vi.fn(async () => undefined),
  media: null as ((request: Request) => Promise<Response>) | null
}))

vi.mock('electron', () => {
  class Window {
    static getAllWindows() {
      return [new Window()]
    }
    static fromWebContents() {
      return new Window()
    }
    webContents = harness.contents
    on = vi.fn()
    isDestroyed = () => false
    loadURL = vi.fn(async () => undefined)
    loadFile = vi.fn(async () => undefined)
  }
  return {
    app: {
      isPackaged: false,
      whenReady: () => Promise.resolve(),
      on: vi.fn(),
      getPath: () => harness.userData,
      setAppUserModelId: vi.fn()
    },
    BrowserWindow: Window,
    ipcMain: {
      handle: (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
        harness.handlers.set(channel, handler)
    },
    dialog: { showMessageBox: harness.prompt },
    protocol: {
      registerSchemesAsPrivileged: vi.fn(),
      handle: (_scheme: string, handler: (request: Request) => Promise<Response>) => {
        harness.media = handler
      }
    },
    shell: { openPath: harness.open, trashItem: harness.trash, showItemInFolder: vi.fn() },
    session: { defaultSession: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() } }
  }
})
vi.mock('../src/main/drives', () => ({ spaceAt: async () => ({ total: 0, free: 0 }), listDrives: async () => [] }))
// Only the rules a test sets are listed, never this computer's own caches.
vi.mock('../src/main/cleanup-windows', () => ({
  discoverWindowsCleanup: async () => harness.cleanupRules,
  openRecycleBin: harness.openRecycleBin
}))
vi.mock('../src/main/cleanup-macos', () => ({ discoverMacCleanup: async () => harness.cleanupRules }))
vi.mock('../src/main/cleanup-linux', () => ({ discoverLinuxCleanup: async () => harness.cleanupRules }))

let fixture: string
let root: string
let target: string
const event = () =>
  ({ sender: harness.contents, senderFrame: harness.contents.mainFrame }) as unknown as IpcMainInvokeEvent
const invoke = (channel: string, ...args: unknown[]) => harness.handlers.get(channel)!(event(), ...args)

beforeAll(async () => {
  fixture = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'diskgrove-ipc-test-'))
  root = path.join(fixture, 'scan')
  target = path.join(root, 'file.txt')
  harness.userData = path.join(fixture, 'settings')
  await fs.mkdir(root)
  await fs.writeFile(target, 'keep me')
  vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173/')
  vi.stubGlobal('__dirname', path.resolve('out/main'))
  await import('../src/main/index')
  // The window is created once the saved settings have loaded.
  await vi.waitFor(() => expect(harness.contents.on).toHaveBeenCalled())
  await invoke('scan:start', root, {})
})

afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  if (
    path.dirname(fixture) !== (await fs.realpath(os.tmpdir())) ||
    !path.basename(fixture).startsWith('diskgrove-ipc-test-')
  ) {
    throw new Error('Unexpected fixture path')
  }
  await fs.rm(fixture, { recursive: true, force: true })
})

it('rejects subframes, foreign windows and foreign documents before file actions', () => {
  const handler = harness.handlers.get('items:delete')!
  expect(() =>
    handler({ ...event(), senderFrame: { url: 'http://localhost:5173/' } } as IpcMainInvokeEvent, [target], 'permanent')
  ).toThrow('untrusted sender')
  expect(() => handler({ ...event(), sender: {} } as IpcMainInvokeEvent, [target], 'permanent')).toThrow(
    'untrusted sender'
  )
  harness.contents.mainFrame.url = 'https://example.com/'
  try {
    expect(() => handler(event(), [target], 'permanent')).toThrow('untrusted sender')
  } finally {
    harness.contents.mainFrame.url = 'http://localhost:5173/'
  }
  expect(harness.prompt).not.toHaveBeenCalled()
})

it('reads byte ranges of scanned files only', async () => {
  const chunk = (await invoke('item:read', target, 2, 3)) as FileChunk
  expect(new TextDecoder().decode(chunk.bytes)).toBe('ep ')
  expect(chunk).toMatchObject({ offset: 2, size: 7 })
  await expect(invoke('item:read', path.join(fixture, 'outside.txt'), 0, 10)).rejects.toThrow('current scan')
  await expect(invoke('item:read', root, 0, 10)).rejects.toThrow('Only files')
  expect(await invoke('item:times', root)).toMatchObject({ modified: expect.any(Number) })
})

it('searches the scan or one of its folders and validates the arguments', async () => {
  expect(await invoke('scan:search', 'FILE', null, 10)).toMatchObject({ root, total: 1, hits: [{ path: target }] })
  expect(await invoke('scan:search', '*.txt', root, 10)).toMatchObject({ root, total: 1 })
  await expect(Promise.resolve().then(() => invoke('scan:search', 42, root, 10))).rejects.toThrow('query')
  await expect(Promise.resolve().then(() => invoke('scan:search', 'file', 'relative/path', 10))).rejects.toThrow(
    'absolute'
  )
})

it('previews the current contents of a file edited after the scan', async () => {
  const notes = path.join(root, 'notes.txt')
  await fs.writeFile(notes, 'draft')
  await invoke('scan:start', root, {})
  await fs.writeFile(notes, 'final text')
  const chunk = (await invoke('item:read', notes, 0, 100)) as FileChunk
  expect(new TextDecoder().decode(chunk.bytes)).toBe('final text')
  expect(await invoke('item:times', notes)).toMatchObject({ modified: expect.any(Number) })
  await fs.rm(notes)
})

it('streams media from the scan with range support and refuses everything else', async () => {
  const image = path.join(root, 'pixel.png')
  await fs.writeFile(image, Buffer.from('0123456789'))
  await invoke('scan:start', root, {})
  const url = (p: string) => `${MEDIA_SCHEME}://file/?path=${encodeURIComponent(p)}`

  const full = await harness.media!(new Request(url(image)))
  expect(full.status).toBe(200)
  expect(full.headers.get('Content-Type')).toBe('image/png')
  expect(await full.text()).toBe('0123456789')

  const partial = await harness.media!(new Request(url(image), { headers: { Range: 'bytes=2-4' } }))
  expect(partial.status).toBe(206)
  expect(partial.headers.get('Content-Range')).toBe('bytes 2-4/10')
  expect(await partial.text()).toBe('234')

  const suffix = await harness.media!(new Request(url(image), { headers: { Range: 'bytes=-3' } }))
  expect(await suffix.text()).toBe('789')
  expect((await harness.media!(new Request(url(image), { headers: { Range: 'bytes=20-' } }))).status).toBe(416)

  // Not a media type, outside the scan, or a directory.
  expect((await harness.media!(new Request(url(target)))).status).toBe(415)
  expect((await harness.media!(new Request(url(path.join(fixture, 'x.png'))))).status).toBe(404)
  expect((await harness.media!(new Request(url(root)))).status).toBe(404)
  await fs.rm(image)
  await invoke('scan:start', root, {})
})

it('lists what the scan could not read and reveals those entries only', async () => {
  const { shell } = await import('electron')
  const locked = path.join(root, 'locked.bin')
  await fs.writeFile(locked, 'x')
  const lstat = fs.lstat.bind(fs)
  const spy = vi.spyOn(fs, 'lstat').mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
    if (String(args[0]).endsWith(locked))
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    return lstat(...args)
  })
  try {
    await invoke('scan:start', root, {})
    expect(await invoke('scan:unreadable', 10)).toEqual({
      folders: 0,
      files: 1,
      items: [{ path: locked, kind: 'file', folder: root, code: 'EPERM' }]
    })
    await invoke('item:reveal', locked)
    expect(shell.showItemInFolder).toHaveBeenCalledWith(locked)
    await expect(invoke('item:reveal', path.join(root, 'missing.bin'))).rejects.toThrow('current scan')
  } finally {
    spy.mockRestore()
    await fs.rm(locked)
    await invoke('scan:start', root, {})
  }
})

it('lists empty folders and broken links, and deletes a broken link after confirmation', async () => {
  const { shell } = await import('electron')
  const empty = path.join(root, 'empty')
  const link = path.join(root, 'dangling')
  const gone = path.join(fixture, 'gone')
  await fs.mkdir(empty)
  await fs.mkdir(gone)
  await fs.symlink(gone, link, 'junction')
  await fs.rm(gone, { recursive: true })
  try {
    await invoke('scan:start', root, {})
    expect(await invoke('scan:empty-folders', null, 10)).toMatchObject({ root, total: 1, hits: [{ path: empty }] })
    expect(await invoke('scan:broken-links', root, 10)).toMatchObject({ root, total: 1, links: [{ path: link }] })
    await invoke('item:reveal', link)
    expect(shell.showItemInFolder).toHaveBeenCalledWith(link)

    harness.prompt.mockClear()
    harness.prompt.mockResolvedValue({ response: 1 })
    expect(await invoke('items:delete', [link], 'permanent')).toEqual({
      mode: 'permanent',
      deleted: [link],
      failed: []
    })
    expect(harness.prompt).toHaveBeenCalledTimes(1)
    await expect(fs.lstat(link)).rejects.toThrow()
    expect(await invoke('scan:broken-links', null, 10)).toMatchObject({ total: 0, links: [] })
  } finally {
    harness.prompt.mockReset()
    await fs.rm(link, { force: true }).catch(() => undefined)
    await fs.rm(empty, { recursive: true, force: true })
    await invoke('scan:start', root, {})
  }
})

it('reveals installed apps and draws their icons by the ID the list gave them, never by a path', async () => {
  const { shell } = await import('electron')
  await expect(Promise.resolve().then(() => invoke('apps:reveal', root))).rejects.toThrow('app id')
  await expect(invoke('apps:reveal', '0123456789abcdef')).rejects.toThrow('no folder')
  expect(shell.showItemInFolder).not.toHaveBeenCalled()
  await expect(Promise.resolve().then(() => invoke('apps:icon', target))).rejects.toThrow('app id')
  expect(await invoke('apps:icon', '0123456789abcdef')).toBeNull()
})

it('reveals and trashes cleanup suggestions only by listed ID, never by raw path', async () => {
  const { shell } = await import('electron')
  vi.mocked(shell.showItemInFolder).mockClear()
  harness.prompt.mockClear()
  await expect(Promise.resolve().then(() => invoke('cleanup:reveal', root))).rejects.toThrow('cleanup id')
  await expect(invoke('cleanup:reveal', '0123456789abcdef')).rejects.toThrow('no longer in the list')
  expect(shell.showItemInFolder).not.toHaveBeenCalled()
  await expect(invoke('cleanup:trash', [root])).rejects.toThrow('cleanup id')
  await expect(invoke('cleanup:trash', ['0123456789abcdef'])).rejects.toThrow('no longer in the list')
  expect(harness.prompt).not.toHaveBeenCalled()
})

it('opens the Recycle Bin itself instead of selecting its hidden folder', async () => {
  const { shell } = await import('electron')
  vi.mocked(shell.showItemInFolder).mockClear()
  const base = { category: 'trash' as const, description: '', canTrash: false, hint: '' }
  const other = path.join(fixture, 'other')
  await fs.mkdir(other)
  await fs.writeFile(path.join(other, 'a.bin'), 'x')
  harness.cleanupRules = [
    { ...base, ruleId: 'bin', name: 'Recycle Bin', paths: [root], reveal: 'recycle-bin' },
    { ...base, ruleId: 'other', name: 'Other', paths: [other] }
  ]
  try {
    const { suggestions } = (await invoke('cleanup:list', true)) as CleanupResult
    const idOf = (name: string) => suggestions.find((s) => s.name === name)!.id
    await invoke('cleanup:reveal', idOf('Recycle Bin'))
    expect(harness.openRecycleBin).toHaveBeenCalledTimes(1)
    expect(shell.showItemInFolder).not.toHaveBeenCalled()
    await invoke('cleanup:reveal', idOf('Other'))
    expect(harness.openRecycleBin).toHaveBeenCalledTimes(1)
    expect(shell.showItemInFolder).toHaveBeenCalledWith(other)
  } finally {
    harness.cleanupRules = []
    await fs.rm(other, { recursive: true, force: true })
  }
})

it('moves a confirmed cleanup suggestion and unloads the scan when its root was moved', async () => {
  const cache = path.join(root, 'cache')
  await fs.mkdir(cache)
  await fs.writeFile(path.join(cache, 'a.bin'), 'cached')
  const rule = { category: 'package' as const, description: '', canTrash: true, hint: '' }
  const listOne = async (name: string, folder: string) => {
    harness.cleanupRules = [{ ...rule, ruleId: name, name, paths: [folder] }]
    return ((await invoke('cleanup:list', true)) as CleanupResult).suggestions[0].id
  }
  harness.trash.mockReset()
  harness.prompt.mockReset()
  try {
    await invoke('scan:start', root, {})
    const cacheId = await listOne('cache', cache)

    harness.prompt.mockResolvedValue({ response: 0 })
    expect(await invoke('cleanup:trash', [cacheId])).toEqual({ mode: 'trash', deleted: [], failed: [] })
    expect(harness.trash).not.toHaveBeenCalled()
    expect(await invoke('scan:node', cache)).toMatchObject({ path: cache })

    // Moving a folder inside the scan only takes that folder out of it.
    harness.prompt.mockResolvedValue({ response: 1 })
    expect(await invoke('cleanup:trash', [cacheId])).toEqual({ mode: 'trash', deleted: [cache], failed: [] })
    expect(harness.trash).toHaveBeenCalledWith(cache)
    expect(await invoke('scan:node', cache)).toBeNull()
    expect(await invoke('scan:node', root)).toMatchObject({ path: root })

    // Moving the scanned folder itself leaves no scan to browse or export.
    expect(await invoke('cleanup:trash', [await listOne('root', root)])).toMatchObject({ deleted: [root] })
    expect(await invoke('scan:node', root)).toBeNull()
    expect(await invoke('export:report', 'json')).toBeNull()
  } finally {
    harness.cleanupRules = []
    harness.trash.mockReset()
    harness.prompt.mockReset()
    await fs.rm(cache, { recursive: true, force: true })
    await invoke('scan:start', root, {})
  }
})

it('cannot bypass native confirmation by invoking delete directly', async () => {
  harness.prompt.mockResolvedValue({ response: 0 })
  expect(await invoke('items:delete', [target], 'permanent')).toEqual({ mode: 'permanent', deleted: [], failed: [] })
  expect(await fs.readFile(target, 'utf8')).toBe('keep me')
  expect(harness.trash).not.toHaveBeenCalled()
})

it('cannot open a scanned item without native confirmation', async () => {
  harness.prompt.mockResolvedValue({ response: 0 })
  await invoke('item:open', target)
  expect(harness.open).not.toHaveBeenCalled()
  harness.prompt.mockResolvedValue({ response: 1 })
  await invoke('item:open', target)
  expect(harness.open).toHaveBeenCalledWith(target)
})

it('rejects paths outside the scan before showing a dialog', async () => {
  await expect(invoke('items:delete', [fixture], 'permanent')).rejects.toThrow('current scan')
  expect(harness.prompt).not.toHaveBeenCalled()
})

it('locks the scan while a native dialog is pending, then rechecks the file', async () => {
  let respond!: (result: { response: number }) => void
  harness.prompt.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        respond = resolve
      })
  )
  const deletion = invoke('items:delete', [target], 'permanent')
  await expect(invoke('scan:start', fixture, {})).rejects.toThrow('deletion')
  await fs.rename(target, path.join(root, 'original.txt'))
  await fs.writeFile(target, 'replacement')
  respond({ response: 1 })
  expect(await deletion).toMatchObject({ deleted: [], failed: [{ path: target }] })
  expect(await fs.readFile(target, 'utf8')).toBe('replacement')
})

it('saves a snapshot of each complete scan and compares the loaded scan with an earlier one', async () => {
  const folder = path.join(root, 'compare-dir')
  await fs.mkdir(folder)
  await fs.writeFile(path.join(folder, 'new.txt'), 'twelve bytes')
  try {
    const earlier = (await invoke('snapshots:list', root)) as SnapshotInfo[]
    await invoke('scan:start', root, {})
    const listed = (await invoke('snapshots:list', root)) as SnapshotInfo[]
    // The scan just finished is the one being compared, so it is not offered as a baseline.
    // Five are kept in all, the current one among them.
    expect(listed).toHaveLength(Math.min(earlier.length + 1, 4))
    expect(((await invoke('snapshots:list', null)) as SnapshotInfo[]).length).toBe(listed.length + 1)

    const result = (await invoke('snapshots:compare', listed[0].id, null, 'children', 10)) as ScanComparison
    expect(result.root).toBe(root)
    expect(result.mode).toBe('children')
    expect(result.filter).toBe('all')
    expect(result.changes).toEqual([
      expect.objectContaining({
        path: folder,
        parentPath: root,
        kind: 'added',
        sizeBefore: 0,
        sizeAfter: 12,
        filesAfter: 1
      })
    ])
    const filtered = (await invoke(
      'snapshots:compare',
      listed[0].id,
      null,
      'children',
      10,
      'removed'
    )) as ScanComparison
    expect(filtered.filter).toBe('removed')
    expect(filtered.changes).toEqual([])
    expect(filtered.counts.added).toBe(1)
    await expect(
      Promise.resolve().then(() => invoke('snapshots:compare', listed[0].id, null, 'children', 10, 'invalid'))
    ).rejects.toThrow('compare filter')
    await expect(
      Promise.resolve().then(() => invoke('snapshots:compare', listed[0].id, null, 'tree', 10))
    ).rejects.toThrow('compare mode')
    await expect(
      Promise.resolve().then(() => invoke('snapshots:compare', '../settings.json', null, 'all', 10))
    ).rejects.toThrow('snapshot id')
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})
