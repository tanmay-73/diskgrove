import { useEffect, useState } from 'react'
import { AppWindow, FolderOpen, GitCompareArrows, HardDrive, Network, RefreshCw, Sparkles, Usb } from 'lucide-react'
import { formatBytes, formatDate, formatNumber, formatPercent } from '@shared/format'
import type { DriveInfo, DriveKind } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { ScrollArea } from '@/components/ui/scroll-area'
import { cn } from '@/lib/utils'
import { useScan } from '@/scan-context'

function kindIcon(kind: DriveKind) {
  if (kind === 'network') return Network
  if (kind === 'removable') return Usb
  return HardDrive
}

function DriveRing({ used, total }: { used: number; total: number }) {
  const r = 22
  const c = 2 * Math.PI * r
  const ratio = total > 0 ? Math.min(1, used / total) : 0
  const color = ratio > 0.9 ? 'var(--destructive)' : ratio > 0.75 ? 'var(--chart-3)' : 'var(--primary)'
  return (
    <svg width="56" height="56" viewBox="0 0 56 56" className="shrink-0">
      <circle cx="28" cy="28" r={r} fill="none" stroke="currentColor" className="text-border" strokeWidth="6" />
      <circle
        cx="28"
        cy="28"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="6"
        strokeLinecap="round"
        className="drive-ring"
        style={{ strokeDasharray: c, strokeDashoffset: c * (1 - ratio), ['--ring-circ' as string]: c }}
        transform="rotate(-90 28 28)"
      />
    </svg>
  )
}

export function StartScreen() {
  const { meta, drives, settings, startScan, refreshDrives, showApps, showCleanup } = useScan()
  const [refreshing, setRefreshing] = useState(false)
  // Recent folders with a saved snapshot, which a new scan can be compared with.
  const [withSnapshots, setWithSnapshots] = useState<ReadonlySet<string>>(new Set())
  const foldPath = (p: string) => (meta?.platform === 'win32' ? p.toLowerCase() : p)

  useEffect(() => {
    let live = true
    window.diskgrove.listSnapshots(null).then(
      (list) => {
        if (live) {
          const isWin = meta?.platform === 'win32'
          setWithSnapshots(new Set(list.map((s) => (isWin ? s.rootPath.toLowerCase() : s.rootPath))))
        }
      },
      () => undefined
    )
    return () => {
      live = false
    }
  }, [settings.recents, meta?.platform])

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="stagger-children mx-auto flex max-w-5xl flex-col gap-8 px-8 py-10">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">Where did my disk space go?</h1>
          <p className="mt-2 max-w-2xl text-muted-foreground">
            Scan a drive or folder to see an Explorer-style tree, size bars, treemap, file types, and the largest files,
            or see how much space each installed app takes — all locally on your machine.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            onClick={async () => {
              const folder = await window.diskgrove.pickFolder()
              if (folder) await startScan(folder)
            }}
          >
            <FolderOpen /> Select folder
          </Button>
          <Button
            variant="outline"
            onClick={async () => {
              setRefreshing(true)
              try {
                await refreshDrives()
              } finally {
                setRefreshing(false)
              }
            }}
          >
            <RefreshCw className={cn(refreshing && 'animate-spin')} /> Refresh drives
          </Button>
          <Button variant="outline" onClick={showApps}>
            <AppWindow /> Installed apps
          </Button>
          <Button variant="outline" onClick={showCleanup}>
            <Sparkles /> Cleanup suggestions
          </Button>
        </div>

        <div>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Drives</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {drives.map((drive, i) => (
              <DriveCard
                key={drive.path}
                drive={drive}
                delay={Math.min(i * 70, 350)}
                onScan={() => void startScan(drive.path)}
              />
            ))}
            {drives.length === 0 ? (
              <p className="text-sm text-muted-foreground">No drives detected. Try selecting a folder instead.</p>
            ) : null}
          </div>
        </div>

        {settings.recents.length > 0 ? (
          <div>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Recent scans</h2>
            <div className="divide-y overflow-hidden rounded-xl border bg-card">
              {settings.recents.map((r, i) => (
                <div
                  key={r.path}
                  className="flex items-center transition-colors duration-150 hover:bg-accent/60"
                  style={{ animationDelay: `${180 + i * 50}ms` }}
                >
                  <button
                    className="flex min-w-0 flex-1 items-center justify-between gap-4 py-2.5 pl-4 pr-2 text-left"
                    onClick={() => void startScan(r.path)}
                  >
                    <span className="truncate font-medium">{r.path}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {formatBytes(r.size)} · {formatNumber(r.files)} files · {formatDate(r.scannedAt)}
                    </span>
                  </button>
                  {withSnapshots.has(foldPath(r.path)) ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="mr-2 shrink-0 text-xs"
                      title="Scan again and show what changed since the last scan"
                      onClick={() => void startScan(r.path, 'compare')}
                    >
                      <GitCompareArrows /> Changes
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <p className="text-xs text-muted-foreground">DiskGrove {__APP_VERSION__}</p>
      </div>
    </ScrollArea>
  )
}

function DriveCard({ drive, delay, onScan }: { drive: DriveInfo; delay: number; onScan: () => void }) {
  const Icon = kindIcon(drive.kind)
  const ratio = drive.total ? drive.used / drive.total : 0
  return (
    <Card className="hover-lift animate-rise flex items-center gap-4 p-4" style={{ animationDelay: `${delay}ms` }}>
      <DriveRing used={drive.used} total={drive.total} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <Icon className="size-4 text-sky-400" />
          <span className="font-semibold">{drive.label}</span>
          {drive.name ? <span className="truncate text-sm text-muted-foreground">{drive.name}</span> : null}
          {drive.fsType ? (
            <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
              {drive.fsType}
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {formatBytes(drive.used)} used of {formatBytes(drive.total)} · {formatBytes(drive.free)} free (
          {formatPercent((1 - ratio) * 100)})
        </p>
        <Progress value={ratio * 100} className="mt-2" />
      </div>
      <Button onClick={onScan}>Scan</Button>
    </Card>
  )
}
