import { useCallback, useEffect, useRef, useState } from 'react'
import type { CleanupProgress, CleanupSuggestion } from '@shared/types'

export interface CleanupSuggestionsState {
  suggestions: CleanupSuggestion[]
  /** The latest progress of a listing, kept after it ends. */
  progress: CleanupProgress | null
  /** The list is being discovered or measured. */
  busy: boolean
  stopping: boolean
  /** Measuring was stopped, so some sizes are missing. */
  cancelled: boolean
  error: string | null
  refresh: () => void
  stop: () => void
}

/**
 * Cleanup suggestions and their sizes. The main process caches the last list and runs one check at
 * a time, so leaving the view and coming back shows the same list, or the check still running.
 */
export function useCleanupSuggestions(): CleanupSuggestionsState {
  const [suggestions, setSuggestions] = useState<CleanupSuggestion[]>([])
  const [progress, setProgress] = useState<CleanupProgress | null>(null)
  const [busy, setBusy] = useState(true)
  const [stopping, setStopping] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const request = useRef(0)

  const load = useCallback(async (refresh: boolean) => {
    const id = ++request.current
    setBusy(true)
    setError(null)
    try {
      const result = await window.diskgrove.listCleanup(refresh)
      if (id !== request.current) return
      setSuggestions(result.suggestions)
      setCancelled(result.cancelled)
    } catch (err) {
      if (id === request.current) {
        setError(err instanceof Error ? err.message : 'Could not list cleanup suggestions')
      }
    } finally {
      if (id === request.current) {
        setBusy(false)
        setStopping(false)
      }
    }
  }, [])

  useEffect(() => {
    const off = window.diskgrove.onCleanupProgress((p) => {
      setProgress(p)
      setError(null)
      if (p.phase === 'listing') return
      setSuggestions(p.suggestions)
      setCancelled(p.cancelled)
    })
    void load(false)
    return off
  }, [load])

  const refresh = useCallback(() => void load(true), [load])

  const stop = useCallback(() => {
    setStopping(true)
    window.diskgrove.cancelCleanup().catch(() => setStopping(false))
  }, [])

  return { suggestions, progress, busy, stopping, cancelled, error, refresh, stop }
}
