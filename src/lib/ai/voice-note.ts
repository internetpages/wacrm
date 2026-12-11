import type { SupabaseClient } from '@supabase/supabase-js'
import { loadAiConfig } from './config'
import { logAiUsage } from './usage'
import {
  TRANSCRIBE_MAX_BYTES,
  TRANSCRIBE_MAX_SECONDS,
  detectUrduScript,
  oggDurationSeconds,
  providerSupportsAudio,
  transcribeAudio,
} from './transcribe'
import { MIRROR_BUCKET } from '@/lib/whatsapp/mirror-inbound-media'

// ============================================================
// Transcribe one inbound voice note and store the result on its
// message row.
//
// Runs from `processInbound`, which itself runs after the webhook has
// answered (inside the route's `after()`), so the voice note is already
// in the inbox and nothing waits on this. The audio is read from the
// copy the inbound path already stored in `chat-media`: for OpenWA that
// copy was downloaded (decrypted) through the gateway's media endpoint,
// for Meta through the Graph API, so this works for both channels
// without a second download.
// ============================================================

/** How many recent customer texts to sample for the Urdu script guess. */
const SCRIPT_SAMPLE_SIZE = 10

export type TranscriptStatus = 'pending' | 'done' | 'failed' | 'skipped' | 'unsupported'

export interface TranscribeVoiceNoteArgs {
  accountId: string
  conversationId: string
  messageRowId: string
  /** Public `chat-media` URL the inbound path stored, or null. */
  mediaUrl: string | null
  mediaType: string | null
}

/** What happened, and the transcript when there is one. */
export interface VoiceNoteOutcome {
  status: TranscriptStatus | null
  transcript: string | null
}

const PUBLIC_OBJECT_MARKER = `/storage/v1/object/public/${MIRROR_BUCKET}/`

/**
 * The `chat-media` object path inside a public URL, only when it sits in
 * this account's folder. Anything else (a foreign URL, another account's
 * folder) returns null and the note is skipped.
 */
export function chatMediaPathFromUrl(mediaUrl: string, accountId: string): string | null {
  let pathname: string
  try {
    pathname = new URL(mediaUrl).pathname
  } catch {
    return null
  }
  const at = pathname.indexOf(PUBLIC_OBJECT_MARKER)
  if (at === -1) return null
  let path: string
  try {
    path = decodeURIComponent(pathname.slice(at + PUBLIC_OBJECT_MARKER.length))
  } catch {
    return null
  }
  if (!path.startsWith(`account-${accountId}/`) || path.includes('..')) return null
  return path
}

async function setStatus(
  db: SupabaseClient,
  messageRowId: string,
  status: TranscriptStatus,
  transcript: string | null = null,
): Promise<void> {
  const { error } = await db
    .from('messages')
    .update({ transcript_status: status, transcript })
    .eq('id', messageRowId)
  if (error) console.error('[voice note] could not save transcript status:', error)
}

async function recentCustomerTexts(
  db: SupabaseClient,
  conversationId: string,
): Promise<string[]> {
  const { data } = await db
    .from('messages')
    .select('content_text')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .eq('content_type', 'text')
    .order('created_at', { ascending: false })
    .limit(SCRIPT_SAMPLE_SIZE)
  return ((data ?? []) as { content_text: string | null }[])
    .map((row) => row.content_text ?? '')
    .filter(Boolean)
}

/**
 * Transcribe an inbound voice note with the account's AI key.
 *
 * Returns `{ status: null }` and touches nothing when AI is off for the
 * account or the "Transcribe voice notes" toggle is off. Otherwise the
 * message row ends in `done` (with the transcript), `skipped` (too big,
 * too long, no stored audio), `unsupported` (the provider has no audio
 * API) or `failed` (provider error, timeout, or no speech). NEVER throws:
 * a failure must leave the bot on its "please type" fallback, not break
 * the inbound pipeline.
 */
export async function transcribeVoiceNote(
  db: SupabaseClient,
  args: TranscribeVoiceNoteArgs,
): Promise<VoiceNoteOutcome> {
  const none: VoiceNoteOutcome = { status: null, transcript: null }
  try {
    const config = await loadAiConfig(db, args.accountId)
    if (!config || !config.transcribeVoiceNotes) return none

    if (!providerSupportsAudio(config.provider)) {
      await setStatus(db, args.messageRowId, 'unsupported')
      return { status: 'unsupported', transcript: null }
    }

    const skip = async (reason: string): Promise<VoiceNoteOutcome> => {
      console.warn(`[voice note] skipping ${args.messageRowId}: ${reason}`)
      await setStatus(db, args.messageRowId, 'skipped')
      return { status: 'skipped', transcript: null }
    }

    const path = args.mediaUrl ? chatMediaPathFromUrl(args.mediaUrl, args.accountId) : null
    if (!path) return skip('no stored audio')

    await setStatus(db, args.messageRowId, 'pending')

    const { data: blob, error: dlErr } = await db.storage.from(MIRROR_BUCKET).download(path)
    if (dlErr || !blob) return skip(`could not read stored audio (${dlErr?.message ?? 'empty'})`)
    if (blob.size > TRANSCRIBE_MAX_BYTES) return skip(`${blob.size} bytes is over the limit`)

    const audio = new Uint8Array(await blob.arrayBuffer())
    if (audio.length === 0) return skip('empty audio')
    const seconds = oggDurationSeconds(audio)
    if (seconds !== null && seconds > TRANSCRIBE_MAX_SECONDS) {
      return skip(`${Math.round(seconds)} s is over the limit`)
    }

    const script = detectUrduScript(await recentCustomerTexts(db, args.conversationId))

    let result
    try {
      result = await transcribeAudio({
        provider: config.provider,
        apiKey: config.apiKey,
        model: config.model,
        audio,
        mimeType: args.mediaType ?? blob.type ?? null,
        script,
      })
    } catch (err) {
      console.error(`[voice note] transcription failed for ${args.messageRowId}:`, err)
      await setStatus(db, args.messageRowId, 'failed')
      return { status: 'failed', transcript: null }
    }

    void logAiUsage(db, {
      accountId: args.accountId,
      conversationId: args.conversationId,
      mode: 'transcription',
      provider: config.provider,
      model: result.model,
      usage: result.usage,
    })

    if (!result.text) {
      // No speech (silence, noise): the bot asks the customer to type.
      await setStatus(db, args.messageRowId, 'failed')
      return { status: 'failed', transcript: null }
    }

    await setStatus(db, args.messageRowId, 'done', result.text)
    return { status: 'done', transcript: result.text }
  } catch (err) {
    console.error(`[voice note] unexpected error for ${args.messageRowId}:`, err)
    try {
      await setStatus(db, args.messageRowId, 'failed')
    } catch {
      // Best effort only.
    }
    return { status: 'failed', transcript: null }
  }
}
