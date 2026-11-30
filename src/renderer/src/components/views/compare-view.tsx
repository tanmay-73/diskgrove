import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ChevronDown,
  Copy,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  GitCompareArrows,
  History,
  Loader2,
  LocateFixed,
  TrendingDown,
  TrendingUp
} from 'lucide-react'
import { formatBytes, formatCount, formatDate, formatNumber } from '@shared/format'
import { baseName } from '@shared/paths'
import type { ChangeKind, CompareFilter, FolderChange, ScanComparison } from '@shared/types'
import { FileGlyph } from '@/components/file-icon'
import { SizeBar } from '@/components/size-bar'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { ScrollArea } from '@/components/ui/scroll-area'
import { revealLabel } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useScan } from '@/scan-context'

const ROW_H = 44

// Narrow: Name (folder underneath in `all` mode) · Change. @xl adds Before and After, @3xl the change in file count.
const GRID_COLS = cn(
  'grid-cols-[minmax(8rem,1fr)_7.5rem]',
  '@xl:grid-cols-[minmax(9rem,1fr)_6.5rem_6.5rem_7.5rem]',
  '@3xl:grid-cols-[minmax(10rem,1fr)_6.5rem_6.5rem_7.5rem_6.5rem]'
)
const GRID_MIN_WIDTH = '16rem'
const CELL = 'flex min-w-0 items-center overflow-hidden whitespace-nowrap border-r border-border/60 px-2.5'
const LAST_CELL = 'flex min-w-0 items-center overflow-hidden whitespace-nowrap px-2.5'
const WIDE = 'hidden @xl:flex'
const WIDER = 'hidden @3xl:flex'

const KINDS: Array<{ id: ChangeKind; label: string; icon: typeof TrendingUp; tone: string; bar: string }> = [
  { id: 'grew', label: 'Grew', icon: TrendingUp, tone: 'text-rose-500', bar: 'rgb(244 63 94 / 0.3)' },
  { id: 'shrank', label: 'Shrank', icon: TrendingDown, tone: 'text-emerald-500', bar: 'rgb(16 185 129 / 0.3)' },
  { id: 'added', label: 'New', icon: FolderPlus, tone: 'text-sky-500', bar: 'rgb(14 165 233 / 0.3)' },
  { id: 'removed', label: 'Removed', icon: FolderMinus, tone: 'text-muted-foreground', bar: 'rgb(148 163 184 / 0.3)' }
]
const KIND = Object.fromEntries(KINDS.map((k) => [k.id, k])) as Record<ChangeKind, (typeof KINDS)[number]>

/** A signed size difference, such as "+1.20 GB" or "−300 KB". */
function signedBytes(delta: number): string {
  if (delta === 0) return '0 B'
  return `${delta > 0 ? '+' : '−'}${formatBytes(Math.abs(delta))}`
}

function signedCount(delta: number): string {
  if (delta === 0) return '0'
  return `${delta > 0 ? '+' : '−'}${formatNumber(Math.abs(delta))}`
}

/** Relative parent path below `scopeRoot` for nested rows in `all` mode, or null for direct children. */
function relativeParent(scopeRoot: string, parentPath: string): string | null {
  if (parentPath === scopeRoot) return null
  const sep = scopeRoot.startsWith('/') ? '/' : '\\'
  const prefix = scopeRoot.endsWith(sep) ? scopeRoot : scopeRoot + sep
  if (parentPath.startsWith(prefix)) return parentPath.slice(prefix.length) || null
  return parentPath
}

export function CompareView() {
  const {
    meta,
    selectedPath,
    scanning,
    complete,
    snapshots,
    snapshotsLoading,
    compareBaseline,
    setCompareBaseline,
    compareMode,
    setCompareMode,
    compareFilter,
    setCompareFilter,
    comparison,
    compareError,
    selectPath,
    locateItem,
    revealItem
  } = useScan()
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null)
  const parentRef = useRef<HTMLDivElement>(null)
  const baseline = snapshots.find((s) => s.id === compareBaseline) ?? null
  // A result for another folder, baseline, mode or filter stays on screen while the new one loads.
  const current =
    comparison !== null &&
    comparison.root === selectedPath &&
    comparison.snapshot.id === compareBaseline &&
    comparison.mode === compareMode &&
    comparison.filter === compareFilter &&
    !scanning &&
    !snapshotsLoading

  const rows = comparison?.changes ?? []
  const maxDelta = rows.reduce((max, c) => Math.max(max, Math.abs(c.sizeAfter - c.sizeBefore)), 0) || 1
  const totalCount = comparison
    ? comparison.counts.grew + comparison.counts.shrank + comparison.counts.added + comparison.counts.removed
    : 0
  const activeCount = comparison ? (compareFilter === 'all' ? totalCount : comparison.counts[compareFilter]) : 0
  const truncated = current && activeCount > rows.length

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_H,
    overscan: 12
  })

  useEffect(() => {
    setFocusedIndex(null)
    parentRef.current?.scrollTo({ top: 0 })
  }, [comparison?.root, compareBaseline, compareMode, compareFilter])

  const openChange = useCallback(
    (change: FolderChange) => {
      if (change.kind !== 'removed') selectPath(change.path)
    },
    [selectPath]
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (rows.length === 0) return
      let next: number | null = null
      if (event.key === 'ArrowDown') next = focusedIndex === null ? 0 : Math.min(rows.length - 1, focusedIndex + 1)
      else if (event.key === 'ArrowUp') next = focusedIndex === null ? rows.length - 1 : Math.max(0, focusedIndex - 1)
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = rows.length - 1
      else if (event.key === 'Enter' && focusedIndex !== null && rows[focusedIndex]) {
        event.preventDefault()
        openChange(rows[focusedIndex])
        return
      }
      if (next !== null) {
        event.preventDefault()
        setFocusedIndex(next)
        virtualizer.scrollToIndex(next)
      }
    },
    [rows, focusedIndex, openChange, virtualizer]
  )

  const loading = !scanning && (snapshotsLoading || (snapshots.length > 0 && !current && !compareError))

  let message: string | null = null
  if (scanning) message = 'Changes appear when the scan finishes.'
  else if (!snapshotsLoading && snapshots.length === 0)
    message =
      'There is no earlier scan of this folder to compare with yet. DiskGrove saves a snapshot after every complete scan, so scan it again later to see what changed.'
  else if (compareError && !comparison) message = compareError

  const directDelta = comparison ? comparison.directFiles.after.size - (comparison.directFiles.before?.size ?? 0) : 0

  return (
    <div className="@container flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-2 text-xs">
        <div role="radiogroup" aria-label="Folders" className="flex shrink-0 items-center rounded-md border p-0.5">
          <SegmentButton active={compareMode === 'children'} onClick={() => setCompareMode('children')}>
            In this folder
          </SegmentButton>
          <SegmentButton active={compareMode === 'all'} onClick={() => setCompareMode('all')}>
            All subfolders
          </SegmentButton>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="h-7 min-w-0 shrink px-2 text-xs"
              disabled={snapshots.length === 0}
              aria-label="Compare with"
            >
              <History />
              <span className="truncate">
                {baseline
                  ? `Since ${formatDate(baseline.scannedAt)}`
                  : snapshotsLoading
                    ? 'Loading scans…'
                    : 'No earlier scan'}
              </span>
              <ChevronDown className="opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-72">
            <DropdownMenuLabel>Compare with the scan of</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={compareBaseline ?? ''} onValueChange={setCompareBaseline}>
              {snapshots.map((s) => (
                <DropdownMenuRadioItem key={s.id} value={s.id}>
                  <span className="flex-1">{formatDate(s.scannedAt)}</span>
                  <span className="tabular text-xs text-muted-foreground">{formatBytes(s.bytes)}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="ml-auto flex shrink-0 items-center gap-2 text-muted-foreground">
          {truncated ? (
            <span className="hidden @lg:inline">
              Largest {formatNumber(rows.length)} of {formatNumber(activeCount)} shown
            </span>
          ) : null}
          {loading ? <Loader2 className="size-3.5 animate-spin text-primary" aria-label="Loading" /> : null}
        </span>
      </div>

      {message ? (
        <p className="animate-fade max-w-xl p-6 text-sm text-muted-foreground">{message}</p>
      ) : comparison ? (
        <>
          <Summary
            comparison={comparison}
            filter={compareFilter}
            onFilter={setCompareFilter}
            optionsChanged={comparison.optionsChanged}
            partial={complete?.cancelled ?? false}
          />
          <ScrollArea
            className="min-h-0 min-w-0 flex-1"
            viewportRef={parentRef}
            viewportClassName="select-none outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            viewportProps={{
              tabIndex: 0,
              role: 'grid',
              'aria-label': 'Changed folders',
              'aria-busy': !current,
              onKeyDown: handleKeyDown
            }}
          >
            <div
              role="row"
              className={cn(
                'sticky top-0 z-20 grid h-8 w-full items-stretch border-b bg-muted text-[11px] font-semibold uppercase tracking-wide text-muted-foreground',
                GRID_COLS
              )}
              style={{ minWidth: GRID_MIN_WIDTH }}
            >
              <span role="columnheader" className={CELL}>
                Folder
              </span>
              <span role="columnheader" className={cn(CELL, WIDE, 'justify-end')}>
                Before
              </span>
              <span role="columnheader" className={cn(CELL, WIDE, 'justify-end')}>
                Now
              </span>
              <span role="columnheader" className={cn(CELL, 'justify-end @max-3xl:border-r-0')}>
                Change
              </span>
              <span role="columnheader" className={cn(LAST_CELL, WIDER, 'justify-end')}>
                Files
              </span>
            </div>
            {rows.length === 0 ? (
              <p className="animate-fade p-6 text-sm text-muted-foreground">
                {compareFilter === 'all'
                  ? directDelta !== 0 || (!comparison.before && comparison.after.size > 0)
                    ? 'No subfolders changed — the change is in files directly inside this folder.'
                    : 'Nothing here changed in size since that scan.'
                  : `No folders here ${compareFilter === 'added' ? 'are new' : compareFilter === 'removed' ? 'were removed' : compareFilter} since that scan.`}
              </p>
            ) : (
              <div
                className={cn('relative transition-opacity', !current && 'opacity-60')}
                style={{ height: virtualizer.getTotalSize(), minWidth: GRID_MIN_WIDTH }}
              >
                {virtualizer.getVirtualItems().map((item) => {
                  const change = rows[item.index]
                  const subtitle = comparison.mode === 'all' ? relativeParent(comparison.root, change.parentPath) : null
                  return (
                    <ChangeRow
                      key={change.path}
                      change={change}
                      subtitle={subtitle}
                      top={item.start}
                      striped={item.index % 2 === 1}
                      focused={focusedIndex === item.index}
                      ratio={Math.abs(change.sizeAfter - change.sizeBefore) / maxDelta}
                      revealText={revealLabel(meta?.platform)}
                      onFocus={() => setFocusedIndex(item.index)}
                      onOpen={change.kind === 'removed' ? undefined : () => openChange(change)}
                      onLocate={
                        change.kind === 'removed'
                          ? undefined
                          : () => locateItem({ kind: 'dir', path: change.path, parentPath: change.parentPath })
                      }
                      onReveal={change.kind === 'removed' ? undefined : () => void revealItem(change.path)}
                    />
                  )
                })}
              </div>
            )}
          </ScrollArea>
        </>
      ) : null}
    </div>
  )
}

function SegmentButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      className={cn(
        'rounded px-2 py-0.5 transition-colors duration-150',
        active ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'
      )}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function Summary({
  comparison,
  filter,
  onFilter,
  optionsChanged,
  partial
}: {
  comparison: ScanComparison
  filter: CompareFilter
  onFilter: (filter: CompareFilter) => void
  optionsChanged: boolean
  partial: boolean
}) {
  const { before, after, directFiles, counts, snapshot } = comparison
  const delta = after.size - (before?.size ?? 0)
  const total = counts.grew + counts.shrank + counts.added + counts.removed
  const directDelta = directFiles.after.size - (directFiles.before?.size ?? 0)
  const directFileDelta = directFiles.after.files - (directFiles.before?.files ?? 0)
  return (
    <div className="shrink-0 space-y-2 border-b px-3 py-2.5 text-xs">
      <p className="text-sm">
        <span className="font-medium" title={comparison.root}>
          {baseName(comparison.root)}
        </span>{' '}
        {before ? (
          <>
            went from <span className="tabular">{formatBytes(before.size)}</span> to{' '}
            <span className="tabular">{formatBytes(after.size)}</span>{' '}
            <span className={cn('tabular font-medium', delta > 0 ? KIND.grew.tone : delta < 0 && KIND.shrank.tone)}>
              ({signedBytes(delta)})
            </span>{' '}
            since {formatDate(snapshot.scannedAt)}
          </>
        ) : (
          <>
            is new (<span className="tabular">{formatBytes(after.size)}</span>) since {formatDate(snapshot.scannedAt)}
          </>
        )}
        <span className="text-muted-foreground">
          {' '}
          · {formatCount(after.files, 'file')}
          {before ? ` (${signedCount(after.files - before.files)})` : ''}
        </span>
      </p>
      {directDelta !== 0 ? (
        <p className="text-muted-foreground">
          Files directly in this folder:{' '}
          <span
            className={cn(
              'tabular font-medium',
              directDelta > 0 ? KIND.grew.tone : directDelta < 0 && KIND.shrank.tone
            )}
          >
            {signedBytes(directDelta)}
          </span>
          {directFiles.before && directFileDelta !== 0 ? (
            <span className="tabular"> ({signedCount(directFileDelta)} files)</span>
          ) : null}
        </p>
      ) : null}
      <div role="radiogroup" aria-label="Show" className="flex flex-wrap items-center gap-1">
        <FilterChip active={filter === 'all'} onClick={() => onFilter('all')} label="All" count={total} />
        {KINDS.map((k) => (
          <FilterChip
            key={k.id}
            active={filter === k.id}
            onClick={() => onFilter(k.id)}
            label={k.label}
            count={counts[k.id]}
            icon={<k.icon className={cn('size-3.5', k.tone)} />}
          />
        ))}
      </div>
      {optionsChanged ? (
        <p className="text-amber-500">
          That scan used different scan options or excluded items, so some differences may come from those.
        </p>
      ) : null}
      {partial ? (
        <p className="text-amber-500">
          This scan was stopped early, so folders it did not reach show as smaller or removed.
        </p>
      ) : null}
    </div>
  )
}

function FilterChip({
  active,
  onClick,
  label,
  count,
  icon
}: {
  active: boolean
  onClick: () => void
  label: string
  count: number
  icon?: ReactNode
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      className={cn(
        'flex items-center gap-1 rounded-full border px-2 py-0.5 transition-colors duration-150',
        active ? 'border-primary/60 bg-primary/15 text-foreground' : 'text-muted-foreground hover:text-foreground'
      )}
      onClick={onClick}
    >
      {icon}
      {label}
      <span className="tabular opacity-70">{formatNumber(count)}</span>
    </button>
  )
}

function ChangeRow({
  change,
  subtitle,
  top,
  striped,
  focused,
  ratio,
  revealText,
  onFocus,
  onOpen,
  onLocate,
  onReveal
}: {
  change: FolderChange
  subtitle: string | null
  top: number
  striped: boolean
  focused: boolean
  ratio: number
  revealText: string
  onFocus: () => void
  onOpen?: () => void
  onLocate?: () => void
  onReveal?: () => void
}) {
  const kind = KIND[change.kind]
  const delta = change.sizeAfter - change.sizeBefore
  const removed = change.kind === 'removed'
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="row"
          aria-selected={focused}
          className={cn(
            'absolute left-0 grid w-full items-stretch border-b border-border/40 text-[13px] transition-colors duration-150',
            GRID_COLS,
            striped && 'bg-muted/30',
            focused && 'bg-accent/70',
            onOpen && 'cursor-default hover:bg-accent/60'
          )}
          style={{ top, height: ROW_H }}
          title={onOpen ? `${change.path}\nDouble-click to compare inside this folder` : change.path}
          onClick={onFocus}
          onContextMenu={onFocus}
          onDoubleClick={onOpen}
        >
          <span role="gridcell" className={cn(CELL, 'gap-2')}>
            <kind.icon className={cn('size-4 shrink-0', kind.tone)} aria-label={kind.label} />
            <FileGlyph name={change.name} kind="dir" />
            <span className="flex min-w-0 flex-1 flex-col leading-tight">
              <span className={cn('truncate', removed && 'text-muted-foreground line-through')}>{change.name}</span>
              {subtitle ? <span className="truncate text-[11px] text-muted-foreground">{subtitle}</span> : null}
            </span>
          </span>
          <span role="gridcell" className={cn(CELL, WIDE, 'justify-end tabular text-muted-foreground')}>
            {change.kind === 'added' ? '—' : formatBytes(change.sizeBefore)}
          </span>
          <span role="gridcell" className={cn(CELL, WIDE, 'justify-end tabular')}>
            {removed ? '—' : formatBytes(change.sizeAfter)}
          </span>
          <span role="gridcell" className={cn(CELL, 'relative justify-end tabular @max-3xl:border-r-0')}>
            <SizeBar ratio={ratio} className="inset-y-[11px]" color={kind.bar} />
            <span className={cn('relative z-10 font-medium', kind.tone)}>{signedBytes(delta)}</span>
          </span>
          <span role="gridcell" className={cn(LAST_CELL, WIDER, 'justify-end tabular text-muted-foreground')}>
            {signedCount(change.filesAfter - change.filesBefore)}
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        {onOpen ? (
          <ContextMenuItem onClick={onOpen}>
            <GitCompareArrows className="size-4" /> Compare inside
          </ContextMenuItem>
        ) : null}
        {onLocate ? (
          <ContextMenuItem onClick={onLocate}>
            <LocateFixed className="size-4" /> Show in Details
          </ContextMenuItem>
        ) : null}
        {onReveal ? (
          <ContextMenuItem onClick={onReveal}>
            <FolderOpen className="size-4" /> {revealText}
          </ContextMenuItem>
        ) : null}
        {onOpen ? <ContextMenuSeparator /> : null}
        <ContextMenuItem onClick={() => void navigator.clipboard.writeText(change.path)}>
          <Copy className="size-4" /> Copy path
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
