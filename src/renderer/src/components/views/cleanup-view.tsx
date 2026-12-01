import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  Clock,
  Copy,
  FolderOpen,
  Gamepad2,
  Globe,
  ListChecks,
  Loader2,
  Package,
  RefreshCw,
  ScanSearch,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  TriangleAlert,
  X
} from 'lucide-react'
import { formatBytes, formatCount, formatNumber } from '@shared/format'
import type { CleanupCategory, CleanupSuggestion } from '@shared/types'
import { SizeBar } from '@/components/size-bar'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useCleanupSuggestions } from '@/hooks/use-cleanup-suggestions'
import { revealLabel } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useScan } from '@/scan-context'

type CategoryFilter = 'all' | CleanupCategory
type SortKey = 'name' | 'size'

interface Sort {
  key: SortKey
  dir: 'asc' | 'desc'
}

const CATEGORY_ORDER: CleanupCategory[] = ['trash', 'temp', 'browser', 'package', 'game']

function categoryLabel(category: CleanupCategory, isWindows: boolean): string {
  switch (category) {
    case 'trash':
      return isWindows ? 'Recycle Bin' : 'Trash'
    case 'temp':
      return 'Temp'
    case 'browser':
      return 'Browser'
    case 'package':
      return 'Packages'
    case 'game':
      return 'Games'
  }
}

function categoryIcon(category: CleanupCategory) {
  switch (category) {
    case 'trash':
      return Trash2
    case 'temp':
      return Clock
    case 'browser':
      return Globe
    case 'package':
      return Package
    case 'game':
      return Gamepad2
  }
}

// Responsive columns matching AppsView / EmptyFoldersView:
// Narrow: Checkbox · Name · Size · Actions. @2xl adds Category, @4xl adds Location.
const GRID_COLS = cn(
  'grid-cols-[2.25rem_minmax(10rem,1fr)_7.25rem_7.25rem]',
  '@2xl:grid-cols-[2.25rem_minmax(12rem,1fr)_6.5rem_7.5rem_7.5rem]',
  '@4xl:grid-cols-[2.25rem_minmax(12rem,1fr)_6.5rem_minmax(12rem,1.1fr)_7.5rem_7.5rem]'
)
const GRID_MIN_WIDTH = '27rem'

const CELL = 'flex min-w-0 items-center overflow-hidden whitespace-nowrap border-r border-border/60 px-2.5'
const LAST_CELL = 'flex min-w-0 items-center overflow-hidden whitespace-nowrap px-2'
const CHECK_CELL = 'flex items-center justify-center border-r border-border/60'
const WIDE_CELL = 'hidden @2xl:flex'
const LOCATION_CELL = 'hidden @4xl:flex'

function fold(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase()
}

function compareSuggestions(a: CleanupSuggestion, b: CleanupSuggestion, sort: Sort): number {
  const dir = sort.dir === 'asc' ? 1 : -1
  let order = 0
  if (sort.key === 'name') {
    order = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) * dir
  } else if (a.size === null || b.size === null) {
    order = a.size === b.size ? 0 : a.size === null ? 1 : -1
  } else {
    order = (a.size - b.size) * dir
  }
  return order || a.name.localeCompare(b.name)
}

function isMovable(item: CleanupSuggestion): boolean {
  return item.movable
}

const stopClick = (event: MouseEvent) => event.stopPropagation()

export function CleanupView() {
  const { meta, startScan, showToast, cleanupTrashing: trashing, trashCleanup } = useScan()
  const { suggestions, progress, busy, stopping, cancelled, error, refresh, stop } = useCleanupSuggestions()
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [sort, setSort] = useState<Sort>({ key: 'size', dir: 'desc' })
  const [activeId, setActiveId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const filterRef = useRef<HTMLInputElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)

  const isWindows = meta?.platform === 'win32'
  const trashName = isWindows ? 'Recycle Bin' : 'Trash'
  const term = fold(query.trim())

  const countsByCategory = useMemo(() => {
    const counts: Record<CleanupCategory, number> = { trash: 0, temp: 0, browser: 0, package: 0, game: 0 }
    for (const item of suggestions) counts[item.category]++
    return counts
  }, [suggestions])

  const rows = useMemo(() => {
    const filtered = suggestions.filter((item) => {
      if (category !== 'all' && item.category !== category) return false
      if (!term) return true
      return [item.name, item.description, item.location, categoryLabel(item.category, isWindows)].some((field) =>
        fold(field).includes(term)
      )
    })
    return filtered.sort((a, b) => compareSuggestions(a, b, sort))
  }, [suggestions, category, term, sort, isWindows])

  const movableRows = useMemo(() => rows.filter(isMovable), [rows])

  // Drop selections for items that left the visible list or are no longer movable.
  const effectiveSelected = useMemo(() => {
    const movableIds = new Set(movableRows.map((r) => r.id))
    const next = new Set<string>()
    for (const id of selectedIds) if (movableIds.has(id)) next.add(id)
    return next
  }, [selectedIds, movableRows])

  const selectedItems = useMemo(
    () => movableRows.filter((item) => effectiveSelected.has(item.id)),
    [movableRows, effectiveSelected]
  )
  const selectedBytes = selectedItems.reduce((sum, item) => sum + (item.size ?? 0), 0)
  const allMovableSelected = movableRows.length > 0 && selectedItems.length === movableRows.length
  const headerChecked: boolean | 'indeterminate' = allMovableSelected
    ? true
    : selectedItems.length > 0
      ? 'indeterminate'
      : false

  const totalBytes = suggestions.reduce((sum, item) => sum + (item.size ?? 0), 0)
  const movableBytes = suggestions.reduce((sum, item) => sum + (item.movable ? (item.size ?? 0) : 0), 0)
  const maxSize = rows.reduce((max, item) => Math.max(max, item.size ?? 0), 0) || 1
  const measuring = busy && progress?.phase === 'measuring'
  const listing = busy && (!progress || progress.phase === 'listing')

  const toggleItem = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const selectAllMovable = useCallback(() => {
    setSelectedIds(new Set(movableRows.map((item) => item.id)))
  }, [movableRows])

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set())
  }, [])

  const reveal = useCallback(
    async (item: CleanupSuggestion) => {
      try {
        await window.diskgrove.revealCleanup(item.id)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not reveal folder')
      }
    },
    [showToast]
  )

  const trash = useCallback(
    async (targets: CleanupSuggestion[]) => {
      const movable = targets.filter(isMovable)
      if (!movable.length || busy || trashing) return
      try {
        const result = await trashCleanup(movable.map((item) => item.id))
        if (result.deleted.length === 0 && result.failed.length === 0) return
        setSelectedIds((prev) => {
          const next = new Set(prev)
          for (const item of movable) next.delete(item.id)
          return next
        })
        const count = result.deleted.length
        const what =
          count === 1 && movable.length === 1
            ? movable[0].name
            : `${formatNumber(count)} folder${count === 1 ? '' : 's'}`
        if (result.failed.length === 0) {
          showToast(`Moved ${what} to ${trashName}. Empty it to free the space.`)
        } else if (count === 0) {
          showToast(`Could not move to ${trashName}: ${result.failed[0].error}`)
        } else {
          showToast(
            `Moved ${what} to ${trashName} · ${formatNumber(result.failed.length)} failed: ${result.failed[0].error}`
          )
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : `Could not move items to ${trashName}`)
      }
    },
    [busy, trashing, trashName, showToast, trashCleanup]
  )

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const command = meta?.platform === 'darwin' ? event.metaKey : event.ctrlKey
      if (command && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        filterRef.current?.focus()
        filterRef.current?.select()
      } else if (event.key === 'F5' && !busy && !trashing) {
        event.preventDefault()
        refresh()
      } else if (event.key === 'Escape' && measuring && !stopping) {
        stop()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [meta, busy, trashing, measuring, stopping, refresh, stop])

  const focusRow = (id: string) => {
    setActiveId(id)
    gridRef.current?.querySelector<HTMLElement>(`[data-cleanup-id="${id}"]`)?.focus()
  }

  const onRowKeyDown = (event: KeyboardEvent, index: number) => {
    if (event.target !== event.currentTarget) return
    const to = (next: number) => {
      const item = rows[Math.max(0, Math.min(rows.length - 1, next))]
      if (item) focusRow(item.id)
    }
    if (event.key === 'ArrowDown') to(index + 1)
    else if (event.key === 'ArrowUp') to(index - 1)
    else if (event.key === 'Home') to(0)
    else if (event.key === 'End') to(rows.length - 1)
    else if (event.key === 'Enter') void reveal(rows[index])
    else if (event.key === ' ' && !busy && isMovable(rows[index])) toggleItem(rows[index].id)
    else return
    event.preventDefault()
  }

  const tabStop = rows.some((item) => item.id === activeId) ? activeId : (rows[0]?.id ?? null)

  let summary: string
  if (listing && suggestions.length === 0) {
    summary = 'Checking known cache and temp folders…'
  } else if (term || category !== 'all') {
    summary = `${formatNumber(rows.length)} of ${formatCount(suggestions.length, 'suggestion')}`
  } else {
    summary = `${formatCount(suggestions.length, 'suggestion')} · ${formatBytes(totalBytes)} found`
    if (movableBytes > 0) summary += ` · ${formatBytes(movableBytes)} movable to ${trashName}`
  }
  // Kept beside the totals, which are too low until the rest is measured.
  if (cancelled && !busy) summary += ' · Stopped: some folders were not measured. Refresh to finish.'

  return (
    <div className="animate-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles className="size-4 text-muted-foreground" /> Cleanup suggestions
          </h1>
          <p className="tabular text-xs text-muted-foreground" aria-live="polite">
            {summary}
          </p>
        </div>
        <div className="ml-auto flex min-w-0 items-center gap-2">
          <div className="relative w-56 min-w-0">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={filterRef}
              value={query}
              placeholder="Filter suggestions"
              aria-label="Filter cleanup suggestions by name, category or location"
              className="h-7 pl-7 pr-7 text-xs"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.stopPropagation()
                  setQuery('')
                } else if (event.key === 'ArrowDown' && rows[0]) {
                  event.preventDefault()
                  focusRow(tabStop ?? rows[0].id)
                }
              }}
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear filter"
                className="absolute right-1 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground"
                onClick={() => {
                  setQuery('')
                  filterRef.current?.focus()
                }}
              >
                <X className="size-3" />
              </button>
            ) : null}
          </div>
          {measuring ? (
            <Button size="sm" variant="outline" aria-label="Stop measuring" disabled={stopping} onClick={stop}>
              <Square />
              {stopping ? 'Stopping…' : 'Stop'}
            </Button>
          ) : null}
          <Button size="sm" variant="outline" disabled={busy || trashing} onClick={refresh}>
            <RefreshCw className={cn(busy && 'animate-spin')} /> Refresh
          </Button>
        </div>
      </div>

      {/* Category filter + selection action bar */}
      <div
        className={cn(
          'flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1 text-xs transition-colors duration-150',
          selectedItems.length > 0 ? 'bg-primary/10' : 'bg-muted/30'
        )}
      >
        {measuring && progress ? (
          <>
            <span className="tabular shrink-0 text-[11px] text-muted-foreground">
              {stopping
                ? 'Stopping…'
                : `Measuring ${formatNumber(progress.measured)} of ${formatNumber(progress.total)}`}
            </span>
            <Progress
              value={progress.total ? (progress.measured / progress.total) * 100 : 0}
              className="h-1 max-w-xs flex-1"
              aria-label="Measuring cleanup folders"
            />
          </>
        ) : listing ? (
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin" /> Finding cleanup locations…
          </span>
        ) : selectedItems.length > 0 ? (
          <>
            <span className="tabular font-medium" aria-live="polite">
              {formatNumber(selectedItems.length)} selected · {formatBytes(selectedBytes)}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1">
              {!allMovableSelected ? (
                <Button variant="ghost" size="sm" className="h-6 px-2" onClick={selectAllMovable}>
                  <ListChecks /> Select all movable
                </Button>
              ) : null}
              <Button
                size="sm"
                className="h-6 px-2.5"
                disabled={busy || trashing}
                onClick={() => void trash(selectedItems)}
              >
                {trashing ? <Loader2 className="animate-spin" /> : <Trash2 />} Move to {trashName}…
              </Button>
              <Button variant="ghost" size="sm" className="h-6 px-2" disabled={trashing} onClick={clearSelection}>
                <X /> Clear
              </Button>
            </span>
          </>
        ) : (
          <>
            <div role="radiogroup" aria-label="Category" className="flex flex-wrap items-center gap-1">
              <FilterPill
                active={category === 'all'}
                label="All"
                count={suggestions.length}
                onClick={() => setCategory('all')}
              />
              {CATEGORY_ORDER.map((cat) =>
                countsByCategory[cat] > 0 ? (
                  <FilterPill
                    key={cat}
                    active={category === cat}
                    label={categoryLabel(cat, isWindows)}
                    count={countsByCategory[cat]}
                    onClick={() => setCategory(cat)}
                  />
                ) : null
              )}
            </div>
            <span className="ml-auto hidden items-center gap-1.5 truncate text-[11px] text-muted-foreground xl:flex">
              <ShieldCheck className="size-3.5 shrink-0 text-emerald-500" />
              {`Nothing is deleted silently — actions only reveal folders or move caches to ${trashName} after confirmation.`}
            </span>
          </>
        )}
      </div>

      <div className="@container min-h-0 min-w-0 flex-1">
        <ScrollArea
          className="h-full min-w-0"
          viewportRef={gridRef}
          viewportClassName="select-none"
          viewportProps={{ role: 'grid', 'aria-label': 'Cleanup suggestions', 'aria-rowcount': rows.length + 1 }}
        >
          <div
            role="row"
            className={cn(
              'sticky top-0 z-20 grid h-8 w-full items-stretch border-b bg-muted text-[11px] font-semibold uppercase tracking-wide text-muted-foreground',
              GRID_COLS
            )}
            style={{ minWidth: GRID_MIN_WIDTH }}
          >
            <div role="columnheader" className={CHECK_CELL}>
              <Checkbox
                aria-label={allMovableSelected ? 'Clear selection' : 'Select all movable suggestions'}
                title={
                  movableRows.length === 0
                    ? `No suggestions can be moved to ${trashName}`
                    : allMovableSelected
                      ? 'Clear selection'
                      : `Select all movable to ${trashName}`
                }
                tabIndex={-1}
                disabled={movableRows.length === 0 || busy || trashing}
                checked={headerChecked}
                onCheckedChange={(value) => (value === true ? selectAllMovable() : clearSelection())}
              />
            </div>
            <SortHeader label="Suggestion" column="name" sort={sort} onSort={setSort} className={CELL} />
            <span role="columnheader" className={cn(CELL, WIDE_CELL)}>
              Category
            </span>
            <span role="columnheader" className={cn(CELL, LOCATION_CELL)}>
              Location
            </span>
            <SortHeader label="Size" column="size" sort={sort} onSort={setSort} align="right" className={CELL} />
            <span role="columnheader" className={cn(LAST_CELL, 'justify-end')}>
              Actions
            </span>
          </div>

          {error ? (
            <div className="animate-fade flex flex-col items-start gap-3 p-6 text-sm">
              <p className="flex items-center gap-2 text-destructive">
                <TriangleAlert className="size-4 shrink-0" /> {error}
              </p>
              <Button size="sm" variant="outline" onClick={refresh}>
                <RefreshCw /> Try again
              </Button>
            </div>
          ) : listing && suggestions.length === 0 ? (
            <div className="space-y-px p-0" aria-hidden>
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="h-14 animate-pulse border-b border-border/40 bg-muted/30" />
              ))}
            </div>
          ) : rows.length === 0 ? (
            <p className="animate-fade p-6 text-sm text-muted-foreground">
              {term
                ? `No cleanup suggestions match “${query.trim()}”.`
                : category !== 'all'
                  ? 'No cleanup suggestions in this category.'
                  : 'Nothing to clean up — no caches, temp folders or Trash items with space were found.'}
            </p>
          ) : (
            <div style={{ minWidth: GRID_MIN_WIDTH }}>
              {rows.map((item, i) => {
                const Icon = categoryIcon(item.category)
                const movable = isMovable(item)
                const checked = effectiveSelected.has(item.id)
                return (
                  <CleanupMenu
                    key={item.id}
                    item={item}
                    platform={meta?.platform}
                    trashName={trashName}
                    movable={movable && !busy}
                    trashing={trashing}
                    onReveal={() => void reveal(item)}
                    onScan={() => void startScan(item.location)}
                    onTrash={() => void trash([item])}
                  >
                    <div
                      role="row"
                      data-cleanup-id={item.id}
                      tabIndex={item.id === tabStop ? 0 : -1}
                      aria-selected={checked || item.id === activeId}
                      title={item.location}
                      className={cn(
                        'grid min-h-14 w-full cursor-default items-stretch border-b border-border/40 text-[13px] outline-none transition-colors duration-150 hover:bg-accent/60 focus-visible:shadow-[inset_0_0_0_1px_var(--ring)]',
                        GRID_COLS,
                        i % 2 === 1 && 'bg-muted/30',
                        (checked || item.id === activeId) && 'bg-primary/15 hover:bg-primary/20'
                      )}
                      onClick={() => setActiveId(item.id)}
                      onFocus={() => setActiveId(item.id)}
                      onDoubleClick={() => void reveal(item)}
                      onKeyDown={(event) => onRowKeyDown(event, i)}
                    >
                      <span role="gridcell" className={CHECK_CELL}>
                        <Checkbox
                          aria-label={movable ? `Select ${item.name}` : `${item.name} cannot be moved to ${trashName}`}
                          title={movable ? `Select ${item.name}` : item.hint}
                          tabIndex={-1}
                          disabled={!movable || busy || trashing}
                          checked={checked}
                          onCheckedChange={() => toggleItem(item.id)}
                          onClick={stopClick}
                          onDoubleClick={stopClick}
                        />
                      </span>
                      <span role="gridcell" className={cn(CELL, 'gap-2.5 py-1.5')}>
                        <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-secondary/70 text-muted-foreground">
                          <Icon className="size-4" aria-hidden />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col leading-tight">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate font-medium">{item.name}</span>
                            {!item.canTrash ? (
                              <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                                Reveal only
                              </span>
                            ) : null}
                          </span>
                          <span className="truncate text-[11px] text-muted-foreground" title={item.description}>
                            {item.description}
                          </span>
                          {item.hint ? (
                            <span className="truncate text-[10px] text-muted-foreground/80" title={item.hint}>
                              {item.hint}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span role="gridcell" className={cn(CELL, WIDE_CELL)}>
                        <span className="truncate rounded bg-secondary px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                          {categoryLabel(item.category, isWindows)}
                        </span>
                      </span>
                      <span role="gridcell" className={cn(CELL, LOCATION_CELL, 'gap-1.5 text-muted-foreground')}>
                        <span className="truncate-start min-w-0 flex-1">
                          <bdi>{item.location}</bdi>
                        </span>
                        {item.targetCount > 1 ? (
                          <span
                            className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] tabular text-muted-foreground"
                            title={`${formatNumber(item.targetCount)} cache folders included`}
                          >
                            +{formatNumber(item.targetCount - 1)}
                          </span>
                        ) : null}
                      </span>
                      <span role="gridcell" className={cn(CELL, 'relative justify-end tabular')}>
                        <SizeCell item={item} ratio={(item.size ?? 0) / maxSize} cancelled={cancelled} />
                      </span>
                      <span
                        role="gridcell"
                        className={cn(LAST_CELL, 'justify-end gap-0.5')}
                        onClick={stopClick}
                        onDoubleClick={stopClick}
                      >
                        <RowTip label={revealLabel(meta?.platform)}>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={`${revealLabel(meta?.platform)}: ${item.name}`}
                            onClick={() => void reveal(item)}
                          >
                            <FolderOpen className="size-3.5" />
                          </Button>
                        </RowTip>
                        <RowTip label="Scan this folder">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={`Scan ${item.name}`}
                            disabled={trashing}
                            onClick={() => void startScan(item.location)}
                          >
                            <ScanSearch className="size-3.5" />
                          </Button>
                        </RowTip>
                        {item.canTrash ? (
                          <RowTip label={`Move to ${trashName}…`}>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-7 text-destructive hover:text-destructive"
                              aria-label={`Move ${item.name} to ${trashName}`}
                              disabled={!movable || busy || trashing}
                              onClick={() => void trash([item])}
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </RowTip>
                        ) : null}
                      </span>
                    </div>
                  </CleanupMenu>
                )
              })}
            </div>
          )}
        </ScrollArea>
      </div>
    </div>
  )
}

function RowTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function FilterPill({
  active,
  label,
  count,
  onClick
}: {
  active: boolean
  label: string
  count: number
  onClick: () => void
}) {
  return (
    <Button
      role="radio"
      aria-checked={active}
      variant={active ? 'secondary' : 'ghost'}
      size="sm"
      className={cn('h-6 gap-1.5 px-2 text-xs', active && 'text-foreground')}
      onClick={onClick}
    >
      <span>{label}</span>
      <span className="tabular text-[11px] text-muted-foreground">{formatNumber(count)}</span>
    </Button>
  )
}

function SortHeader({
  label,
  column,
  sort,
  onSort,
  align,
  className
}: {
  label: string
  column: SortKey
  sort: Sort
  onSort: (sort: Sort) => void
  align?: 'right'
  className: string
}) {
  const active = sort.key === column
  return (
    <span
      role="columnheader"
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={cn(className, 'p-0')}
    >
      <button
        type="button"
        title={`Sort by ${label.toLowerCase()}`}
        className={cn(
          'flex h-full min-w-0 flex-1 items-center gap-1 bg-transparent px-2.5 uppercase tracking-wide text-inherit transition-colors duration-150 hover:text-foreground focus-visible:text-foreground focus-visible:outline-none',
          align === 'right' && 'justify-end',
          active && 'text-foreground'
        )}
        onClick={() =>
          onSort({
            key: column,
            dir: active ? (sort.dir === 'asc' ? 'desc' : 'asc') : column === 'name' ? 'asc' : 'desc'
          })
        }
      >
        <span className="min-w-0 truncate">{label}</span>
        {active ? (
          sort.dir === 'desc' ? (
            <ArrowDown className="size-3 shrink-0 animate-icon-pop" />
          ) : (
            <ArrowUp className="size-3 shrink-0 animate-icon-pop" />
          )
        ) : null}
      </button>
    </span>
  )
}

function SizeCell({ item, ratio, cancelled }: { item: CleanupSuggestion; ratio: number; cancelled: boolean }) {
  if (item.sizeKind === 'pending') {
    return (
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3 animate-spin" /> Measuring…
      </span>
    )
  }
  if (item.sizeKind === 'unknown' || item.size === null) {
    return (
      <span
        className="text-muted-foreground"
        title={cancelled ? 'Not measured: measuring was stopped' : 'Size could not be measured'}
      >
        —
      </span>
    )
  }
  // Nothing was counted, so 0 B would look like an empty folder.
  if (item.partial && item.size === 0 && item.files === 0) {
    return (
      <span
        className="flex items-center gap-1 text-[11px] text-muted-foreground"
        title="DiskGrove couldn't read this location, so its size is unknown"
      >
        <TriangleAlert className="size-3.5 shrink-0 text-amber-400" aria-hidden /> Couldn't read
      </span>
    )
  }
  const filesText = item.files !== null ? ` · ${formatCount(item.files, 'file')}` : ''
  const onDisk = item.allocated === null ? '' : ` · ${formatBytes(item.allocated)} on disk`
  return (
    <>
      <SizeBar ratio={ratio} className="inset-y-[10px]" />
      <span
        className="relative z-10 flex items-center gap-1.5"
        title={`${formatBytes(item.size)}${onDisk}${filesText}`}
      >
        {item.partial ? (
          <span
            role="img"
            aria-label="Some files could not be read, so the size may be low"
            title="Some files could not be read, so the size may be low"
            className="flex text-amber-400"
          >
            <TriangleAlert className="size-3.5" />
          </span>
        ) : null}
        {formatBytes(item.size)}
      </span>
    </>
  )
}

function CleanupMenu({
  item,
  platform,
  trashName,
  movable,
  trashing,
  onReveal,
  onScan,
  onTrash,
  children
}: {
  item: CleanupSuggestion
  platform: string | undefined
  trashName: string
  movable: boolean
  trashing: boolean
  onReveal: () => void
  onScan: () => void
  onTrash: () => void
  children: ReactNode
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={onReveal}>
          <FolderOpen className="size-4" /> {revealLabel(platform)}
        </ContextMenuItem>
        <ContextMenuItem disabled={trashing} onClick={onScan}>
          <ScanSearch className="size-4" /> Scan this folder
        </ContextMenuItem>
        {item.canTrash ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={!movable || trashing}
              className="text-destructive focus:text-destructive"
              onClick={onTrash}
            >
              <Trash2 className="size-4" /> Move to {trashName}…
            </ContextMenuItem>
          </>
        ) : null}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={() => void navigator.clipboard.writeText(item.location)}>
          <Copy className="size-4" /> Copy location
        </ContextMenuItem>
        <ContextMenuItem onClick={() => void navigator.clipboard.writeText(item.name)}>
          <Copy className="size-4" /> Copy name
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
