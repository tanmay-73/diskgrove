# DiskGrove

DiskGrove is a desktop disk space analyzer built with Electron, React and TypeScript.
Packaging targets Windows, macOS (beta) and Linux.

DiskGrove is free and open source, and works the same way on every platform it
supports. Everything stays on your computer: there is no account, telemetry or
cloud service. You can preview a file before deleting it, and nothing is opened
or deleted without your confirmation.

![DiskGrove treemap view of a scanned folder](docs/screenshots/treemap.png)

## What it does

- Browse folder sizes in a tree, table, treemap, sunburst chart, pie chart or bar chart.
- Explore file extensions, modification ages and the largest files.
- Search file and folder names in the selected folder or across the entire scan.
  Plain text matches anywhere in a name; with `*` or `?` the whole name must
  match. Matching ignores case and Unicode normalization differences. Results
  update while a scan runs, and the largest 2,000 are listed with the total count.
  Press Ctrl+F (⌘F on macOS) to search.
- Find duplicate content using SHA-256, with full-file verification after sampling.
- List empty folders and broken links, and delete them with the same confirmation.
  Only the outermost empty folder of a nest is listed, and a folder holding anything
  the scan skipped, such as hidden files or links, never counts as empty.
- Preview the selected file in a side pane: images, video, audio, PDF, text and code,
  CSV, Word, Excel, PowerPoint and ZIP contents, with dates, dimensions, duration and
  document properties. Previews are read-only and never run file content.
- See how much space each installed app takes, with its icon, version, publisher
  and install date. Filter the list, sort it, reveal an app's folder or scan it.
- Find caches, temporary files and Trash / Recycle Bin contents that take up space,
  and move supported caches to Trash / Recycle Bin. See
  [Cleanup suggestions](#cleanup-suggestions).
- See what changed since an earlier scan of the same folder: which folders grew,
  shrank, appeared or disappeared, and by how much. **Changes** on a recent scan
  scans it again and opens this view. See [Scan history](#scan-history).
- Export CSV, JSON or a standalone HTML report.
- Reveal items in the file manager, open them, or move them to Trash / Recycle Bin.
  Permanent deletion is also available. Opening and deletion require a native
  confirmation dialog.

| Details                                                                       | Extensions                                                                             | Duplicates                                                                             |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [![Details view](docs/screenshots/details.png)](docs/screenshots/details.png) | [![Extensions view](docs/screenshots/extensions.png)](docs/screenshots/extensions.png) | [![Duplicates view](docs/screenshots/duplicates.png)](docs/screenshots/duplicates.png) |

## Install

Download the installer for your system from
[Releases](https://github.com/tanmay-73/diskgrove/releases):

| System                      | File                                        |
| --------------------------- | ------------------------------------------- |
| Windows (x64)               | `DiskGrove-<version>-win-x64.exe`           |
| macOS (Apple silicon, beta) | `DiskGrove-<version>-mac-arm64.dmg`         |
| macOS (Intel, beta)         | `DiskGrove-<version>-mac-x64.dmg`           |
| Linux (x64)                 | `DiskGrove-<version>-linux-x86_64.AppImage` |
| Debian, Ubuntu (x64)        | `DiskGrove-<version>-linux-amd64.deb`       |

The macOS builds are in beta. Please report any problems in
[Issues](https://github.com/tanmay-73/diskgrove/issues).

Each file has a `.sha256` checksum beside it. Check a download with
`sha256sum -c <file>.sha256` on Linux, `shasum -a 256 -c <file>.sha256` on macOS,
or compare the output of `Get-FileHash <file>` in PowerShell on Windows.

The builds are not code-signed, so the operating system warns before the first
launch:

- **Windows:** SmartScreen shows "Windows protected your PC". Choose
  **More info**, then **Run anyway**.
- **macOS:** after dragging DiskGrove to Applications, macOS refuses to open it
  because it cannot verify the developer. Open **System Settings > Privacy &
  Security** and choose **Open Anyway** next to the DiskGrove message. If macOS
  instead reports that the app "is damaged", run
  `xattr -cr /Applications/DiskGrove.app` in Terminal and open it again.
- **Linux:** make the AppImage executable with
  `chmod +x DiskGrove-*.AppImage`. AppImages need FUSE 2, which Ubuntu 22.04 and
  later do not install by default: install `libfuse2t64` (Ubuntu 24.04 and later)
  or `libfuse2` (Ubuntu 22.04). Without it, run the AppImage with
  `APPIMAGE_EXTRACT_AND_RUN=1` set, which unpacks it to a temporary folder on
  each launch.
- **Debian and Ubuntu:** install the package with
  `sudo apt install ./DiskGrove-*-linux-amd64.deb`, which also installs its
  dependencies. DiskGrove then appears in the applications menu and runs as
  `diskgrove` from a terminal. It installs to `/opt/DiskGrove`.

## Development

Install Node.js 22.12 or newer (Node 24 LTS is used in CI) and npm, then:

```sh
npm ci
npm run dev
```

```sh
npm run check         # formatting, TypeScript and regression tests
npm run build        # compile main, preload and renderer into out/
npm audit            # include build tools, bundled libraries and the Electron runtime
```

Use `npm run format` to apply formatting.

## Packaging

```sh
npm run pack         # unpacked app in release/
npm run dist         # installer for the current platform
```

The configured targets are Windows NSIS, macOS DMG (Apple silicon and Intel,
in beta) and Linux AppImage and .deb. Build on the target operating system. Signing and
notarization are not configured, so local artifacts are unsigned. Pushing a
version tag builds all three in GitHub Actions; see
[Releasing](CONTRIBUTING.md#releasing).

The Windows installer registers an uninstaller and the .deb is removed with apt.
The macOS and Linux builds also bundle `resources/uninstall.sh`; see
[Uninstalling](#uninstalling).

## Uninstalling

Every uninstaller asks whether to remove your settings and recent scans too.
They live in `settings.json` and the `snapshots` folder in the data folder; the
caches beside them always go.

On Windows, uninstall from **Settings > Apps** or run `Uninstall DiskGrove.exe`
in the install folder. This removes the program files, shortcuts, registry
entries, the cached installer in `%LOCALAPPDATA%\diskgrove-updater` and the
data folder `%APPDATA%\diskgrove`. A silent uninstall (`/S`) keeps the settings
unless `--delete-app-data` is passed. Installing a newer version over an existing
one keeps everything.

The macOS app and the AppImage have no installer, so they carry an uninstall
script instead. It lists what it will delete and asks before deleting. `-y` skips the
questions and keeps the settings; add `--delete-app-data` to remove them.

```sh
# macOS
sh /Applications/DiskGrove.app/Contents/Resources/uninstall.sh

# Linux, from the folder that holds the AppImage
./DiskGrove-1.0.0-linux-x86_64.AppImage --appimage-extract resources/uninstall.sh
sh squashfs-root/resources/uninstall.sh
```

On macOS this removes the app and its files under `~/Library` (the data folder
`Application Support/diskgrove`, caches, preferences, logs and saved window
state). On Linux it removes the AppImage, the data folder `~/.config/diskgrove`,
`~/.cache/diskgrove` and any menu entry added by AppImageLauncher or appimaged.
If the AppImage is somewhere the script does not look, pass its path as an
argument.

For the .deb package, run the bundled script first if you also want your data
removed, then remove the package. apt removes the program files, the menu entry,
the `diskgrove` command and the AppArmor profile, but not the data in your home
directory.

```sh
sh /opt/DiskGrove/resources/uninstall.sh
sudo apt remove diskgrove
```

## Scan behavior and limits

Scans are snapshots. Stopping a scan keeps the partial results: the status bar
and title bar mark them as partial, and the scan is not added to recent scans.
Rescan after changes outside DiskGrove.

Items DiskGrove cannot read, such as folders the account may not open, are left
out of the sizes. The status bar counts them; click the count to list them.
Folders that could not be read are marked in the tree and the details table.
Items deleted while the scan runs are not counted.

Symbolic links and junctions are skipped by default. Enabling **Follow links**
includes their targets and stops directory cycles. Shared targets may be counted
more than once. File actions through linked directories are refused; scan the
target directly to manage those files.

**Excluded items** in the settings menu lists what scans leave out. A name such
as `node_modules` or `.git`, or a pattern with `*` and `?` such as `*.tmp`,
matches files and folders anywhere in the scan, ignoring case. A full path
leaves out that one folder. Excluded items are not opened, so they do not count
toward any size; scan an excluded folder directly to see it.

On Linux, kernel virtual filesystems such as `/proc` and `/sys` are listed but
not scanned unless one is chosen as the scan root: their files report sizes that
are not stored anywhere. On macOS, `/dev` is treated the same way, and folders
that the system volume shares with `/System/Volumes/Data` are counted once, under
their usual paths such as `/Users`.

Allocated size uses filesystem block counts where available and otherwise
estimates with 4 KiB blocks. Duplicate savings are estimates: hard links,
compression and reflinks can make the actual recoverable space smaller. Scans
keep metadata in memory: about 250 MB of RAM per million files and folders.

The app has no telemetry or cloud service. Recent scan paths and scan snapshots
are saved locally in Electron's user-data directory and stay there after
uninstalling unless you choose to remove them. Reports contain filenames and full
paths; review them before sharing.

## Scan history

After every complete scan, DiskGrove saves a snapshot of it in the `snapshots`
folder of the data folder: each folder's path, size and file count, but no file
names. It keeps the last five snapshots of each folder on the recent scans list
and removes the snapshots of a folder once it drops off that list. A stopped scan
is not saved. Snapshots are gzip-compressed JSON.

**Changes** compares the current scan with the previous snapshot of the same
folder, or with an older one picked from the list. It covers the folder selected
in the tree: either the folders directly inside it or every changed folder below
it, the largest changes first, along with the net change of files directly
inside the selected folder. A new or removed folder is listed where it starts,
not again for each folder inside it, and existing folders whose size did not
change are left out. Double-click a folder to compare inside it. When the
snapshot was taken with other scan options or excluded items, the view says so,
since those change what is counted.

## Installed apps

**Apps** lists the installed applications and measures each one by adding up its
files, the same way a scan does. Sizes appear as each app is measured; Escape or
**Stop** ends measuring early.

- **Windows:** programs registered in Settings > Apps, for all users and the
  current user, and Microsoft Store apps. A program that records no install folder
  is measured from the folder of its icon or uninstaller when that lies in Program
  Files or AppData. Otherwise its installer's own estimate is shown, marked `≈`.
  Programs no installer registered, such as portable ones, are found from their
  Start menu and desktop shortcuts and measured in the folder the shortcut points
  into, when that is in Program Files, AppData or a folder of its own outside your
  user folder. Apps installed with Scoop, for you or for all users, are measured
  in their Scoop folder, with every version Scoop keeps.
- **macOS:** app bundles in `/Applications` and `~/Applications`, including one
  folder level down such as `/Applications/Utilities`. Apps in
  `/System/Applications` are part of the read-only system volume and are not listed.
- **Linux:** applications in the menu. Flatpak apps are measured in their
  installation folder, snaps by the snap files on disk (including the older
  revisions snapd keeps), AppImages by their file, and deb, RPM and pacman
  packages by the files the package installed. Programs in their own folder under
  `/opt` are measured there.
- **Homebrew (macOS and Linux):** formulae you installed, measured in their
  Cellar folder with every version kept there. Formulae installed only as another
  formula's dependency are not listed. Casks move their apps into Applications,
  where they are listed as bundles.
- **Games:** games installed by Steam (in every Steam library folder), the Epic
  Games Launcher, GOG Galaxy (Windows), Legendary and Heroic (its Epic and GOG
  libraries). Each is measured in its install folder, using what the launcher
  records about where its games are. When the folder cannot be measured, the
  launcher's own size is shown where it records one, marked `≈`. On Linux this includes Flatpak and snap installs of
  Steam and Heroic.

Sizes cover the installed program only: settings, caches, documents and other
data an app stores elsewhere are not included. Package sizes leave out shared
libraries and other packages they depend on, and Flatpak sizes leave out shared
runtimes. When one listed app's folder is inside another's, such as an updater,
the total counts it once. Files DiskGrove cannot read make a size too low; those
apps are marked.

Each app shows the icon its system shows: the icon a Windows program registered
(or the one Windows Installer keeps for it) and a Store app's logo, a bundle's
Finder icon on macOS, and on Linux the icon its menu entry names, from the
hicolor icon theme or pixmaps. Apps without one get a generic icon.

## Cleanup suggestions

**Cleanup** checks a fixed set of known locations and measures the ones that exist,
the largest first. Empty ones are left out. Escape or **Stop** ends measuring early;
the totals then cover only what was measured, and **Refresh** measures everything
again.

- **Trash / Recycle Bin:** on Windows, your own Recycle Bin on every fixed drive, not
  other accounts'. On macOS and Linux, the Trash in your user folder, not the ones on
  other drives.
- **Temporary files:** your own and the system's temporary folders.
- **Browsers:** caches of Chrome, Edge, Brave, Vivaldi, Opera and Firefox, plus Arc
  and Safari on macOS and Chromium on Linux. On Linux this includes the Flatpak
  versions of Chrome, Chromium, Edge, Brave and Firefox, and the Firefox snap.
  Bookmarks, history, passwords and cookies are not included.
- **Packages:** npm (except packages kept by `npx`) and pip caches, the Homebrew
  cache on macOS and Linux, and apt's downloaded packages on Linux.
- **Games:** Steam shader caches in every Steam library folder.

Browser caches, Steam shader caches, and npm, pip and Homebrew caches in their
default locations can be moved to Trash / Recycle Bin, after a native confirmation
dialog. Close the app that uses a cache first. DiskGrove checks that each folder is
still the one it listed before moving it, and nothing here is deleted permanently.
**Moving a cache does not free its space until you empty Trash / Recycle Bin**; its
size is updated after each move. No scan can start until the move finishes.

Everything else is marked **Reveal only**: Trash / Recycle Bin, temporary folders,
apt's packages, npm, pip or Homebrew caches moved elsewhere with
`npm_config_cache`, `PIP_CACHE_DIR` or `HOMEBREW_CACHE`, and on Linux, browser, pip
and Homebrew caches moved with `XDG_CACHE_HOME`. Flatpak and Snap browser caches
are not affected by `XDG_CACHE_HOME`. Any suggestion's folder can also be scanned.
When a suggestion covers several folders, reveal and scan open the largest one; for
the Recycle Bin, reveal opens the Recycle Bin itself.

Links are not followed. Files DiskGrove cannot read make a size too low; those
suggestions are marked, and show **Couldn't read** when nothing could be counted.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the source layout, checks and manual
test procedure. Security boundaries and reporting instructions are in
[SECURITY.md](SECURITY.md).

Licensed under [MIT](LICENSE).

UI components are adapted from [shadcn/ui](https://github.com/shadcn-ui/ui).
See [third-party notices](THIRD_PARTY_NOTICES.md) for the upstream copyright
and license. Packaged builds also include `THIRD_PARTY_LICENSES.txt`, which lists
every bundled library with its license.
