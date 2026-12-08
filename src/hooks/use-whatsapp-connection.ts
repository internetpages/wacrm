'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import {
  OPENWA_RECHECK_MS,
  loadWhatsappConnection,
  type WhatsappConnection,
} from '@/lib/inbox/whatsapp-connection'

/**
 * WhatsApp connection state for the inbox banner.
 *
 * Meta accounts: checked once per mount, as before.
 * OpenWA accounts: the session can drop mid-day, so the check re-runs on
 * the inbox's resync triggers (`resyncToken`: realtime reconnect, tab
 * back in view, manual refresh), every OPENWA_RECHECK_MS while the tab
 * is open, and `markNotConnected()` flips the banner at once when a send
 * fails with `not_connected`.
 */
export function useWhatsappConnection(resyncToken: number) {
  const [state, setState] = useState<WhatsappConnection>({ channel: 'meta', connected: null })
  const [recheck, setRecheck] = useState(0)
  const loadedChannel = useRef<WhatsappConnection['channel'] | null>(null)

  useEffect(() => {
    // After the first load, only an OpenWA account re-checks.
    if (loadedChannel.current !== null && loadedChannel.current !== 'openwa') return
    let cancelled = false
    void loadWhatsappConnection(createClient()).then((next) => {
      if (cancelled || !next) return
      loadedChannel.current = next.channel
      setState((prev) =>
        prev.channel === next.channel && prev.connected === next.connected ? prev : next,
      )
    })
    return () => {
      cancelled = true
    }
  }, [resyncToken, recheck])

  useEffect(() => {
    if (state.channel !== 'openwa') return
    const id = setInterval(() => setRecheck((n) => n + 1), OPENWA_RECHECK_MS)
    return () => clearInterval(id)
  }, [state.channel])

  const markNotConnected = useCallback(() => {
    setState((prev) => (prev.connected === false ? prev : { ...prev, connected: false }))
  }, [])

  return { ...state, markNotConnected }
}
