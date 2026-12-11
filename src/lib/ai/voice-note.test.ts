import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiConfig } from './types'

const loadAiConfig = vi.fn()
const logAiUsage = vi.fn()
const transcribeAudio = vi.fn()

vi.mock('./config', () => ({ loadAiConfig: (...a: unknown[]) => loadAiConfig(...a) }))
vi.mock('./usage', () => ({ logAiUsage: (...a: unknown[]) => logAiUsage(...a) }))
vi.mock('./transcribe', async (orig) => ({
  ...(await orig<typeof import('./transcribe')>()),
  transcribeAudio: (...a: unknown[]) => transcribeAudio(...a),
}))

const { transcribeVoiceNote, chatMediaPathFromUrl } = await import('./voice-note')

const ACCOUNT = '11111111-1111-1111-1111-111111111111'
const MEDIA_URL = `https://db.example.co/storage/v1/object/public/chat-media/account-${ACCOUNT}/inbound/wamid_1.ogg`

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'AIza-test',
    baseUrl: null,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    embeddingsProvider: 'openai',
    transcribeVoiceNotes: true,
    ...overrides,
  }
}

/** An Ogg stream whose last page says it lasts `seconds`. */
function ogg(seconds: number): Uint8Array {
  const page = (granule: number) => {
    const p = new Uint8Array(32)
    p.set([0x4f, 0x67, 0x67, 0x53], 0)
    new DataView(p.buffer).setUint32(6, granule, true)
    return p
  }
  const out = new Uint8Array(64)
  out.set(page(0), 0)
  out.set(page(seconds * 48_000), 32)
  return out
}

interface FakeDb {
  db: SupabaseClient
  updates: Record<string, unknown>[]
  downloads: string[]
}

function fakeDb(audio: Uint8Array | null, customerTexts: string[] = ['Salam bhai']): FakeDb {
  const updates: Record<string, unknown>[] = []
  const downloads: string[] = []
  const selectChain = {
    eq: () => selectChain,
    order: () => selectChain,
    limit: () =>
      Promise.resolve({ data: customerTexts.map((t) => ({ content_text: t })), error: null }),
  }
  const db = {
    from: () => ({
      update: (row: Record<string, unknown>) => {
        updates.push(row)
        return { eq: () => Promise.resolve({ error: null }) }
      },
      select: () => selectChain,
    }),
    storage: {
      from: () => ({
        download: (path: string) => {
          downloads.push(path)
          return Promise.resolve(
            audio
              ? { data: new Blob([new Uint8Array(audio)], { type: 'audio/ogg' }), error: null }
              : { data: null, error: { message: 'not found' } },
          )
        },
      }),
    },
  }
  return { db: db as unknown as SupabaseClient, updates, downloads }
}

const ARGS = {
  accountId: ACCOUNT,
  conversationId: 'conv-1',
  messageRowId: 'msg-1',
  mediaUrl: MEDIA_URL,
  mediaType: 'audio/ogg; codecs=opus',
}

beforeEach(() => {
  loadAiConfig.mockReset()
  logAiUsage.mockReset()
  transcribeAudio.mockReset()
})

describe('transcribeVoiceNote', () => {
  it('transcribes, saves the transcript and logs usage as transcription', async () => {
    loadAiConfig.mockResolvedValue(config())
    transcribeAudio.mockResolvedValue({
      text: 'Woo Cloud 1 ka price kya hai?',
      model: 'gemini-3.5-flash-lite',
      usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
    })
    const { db, updates, downloads } = fakeDb(ogg(8))

    const out = await transcribeVoiceNote(db, ARGS)

    expect(out).toEqual({ status: 'done', transcript: 'Woo Cloud 1 ka price kya hai?' })
    expect(downloads).toEqual([`account-${ACCOUNT}/inbound/wamid_1.ogg`])
    expect(updates).toEqual([
      { transcript_status: 'pending', transcript: null },
      { transcript_status: 'done', transcript: 'Woo Cloud 1 ka price kya hai?' },
    ])
    expect(transcribeAudio).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'gemini', script: 'roman', mimeType: 'audio/ogg; codecs=opus' }),
    )
    expect(logAiUsage).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ mode: 'transcription', provider: 'gemini', conversationId: 'conv-1' }),
    )
  })

  it('marks the note unsupported for a provider without audio, without downloading', async () => {
    loadAiConfig.mockResolvedValue(config({ provider: 'anthropic' }))
    const { db, updates, downloads } = fakeDb(ogg(8))

    const out = await transcribeVoiceNote(db, ARGS)

    expect(out).toEqual({ status: 'unsupported', transcript: null })
    expect(updates).toEqual([{ transcript_status: 'unsupported', transcript: null }])
    expect(downloads).toEqual([])
    expect(transcribeAudio).not.toHaveBeenCalled()
  })

  it('falls back (failed, no transcript) when the provider call fails', async () => {
    loadAiConfig.mockResolvedValue(config({ provider: 'openai', model: 'gpt-5.4-mini' }))
    transcribeAudio.mockRejectedValue(new Error('provider down'))
    const { db, updates } = fakeDb(ogg(8))

    const out = await transcribeVoiceNote(db, ARGS)

    expect(out).toEqual({ status: 'failed', transcript: null })
    expect(updates.at(-1)).toEqual({ transcript_status: 'failed', transcript: null })
    expect(logAiUsage).not.toHaveBeenCalled()
  })

  it('falls back when the audio has no speech', async () => {
    loadAiConfig.mockResolvedValue(config())
    transcribeAudio.mockResolvedValue({ text: '', model: 'm', usage: null })
    const { db, updates } = fakeDb(ogg(3))

    const out = await transcribeVoiceNote(db, ARGS)

    expect(out).toEqual({ status: 'failed', transcript: null })
    expect(updates.at(-1)).toEqual({ transcript_status: 'failed', transcript: null })
  })

  it('skips audio longer than 5 minutes without calling the provider', async () => {
    loadAiConfig.mockResolvedValue(config())
    const { db, updates } = fakeDb(ogg(5 * 60 + 1))

    const out = await transcribeVoiceNote(db, ARGS)

    expect(out).toEqual({ status: 'skipped', transcript: null })
    expect(updates.at(-1)).toEqual({ transcript_status: 'skipped', transcript: null })
    expect(transcribeAudio).not.toHaveBeenCalled()
  })

  it('skips audio over 10 MB without calling the provider', async () => {
    loadAiConfig.mockResolvedValue(config())
    const { db } = fakeDb(new Uint8Array(10 * 1024 * 1024 + 1))

    const out = await transcribeVoiceNote(db, ARGS)

    expect(out.status).toBe('skipped')
    expect(transcribeAudio).not.toHaveBeenCalled()
  })

  it('does nothing when AI is off or the toggle is off', async () => {
    loadAiConfig.mockResolvedValue(null)
    const a = fakeDb(ogg(8))
    expect(await transcribeVoiceNote(a.db, ARGS)).toEqual({ status: null, transcript: null })
    expect(a.updates).toEqual([])

    loadAiConfig.mockResolvedValue(config({ transcribeVoiceNotes: false }))
    const b = fakeDb(ogg(8))
    expect(await transcribeVoiceNote(b.db, ARGS)).toEqual({ status: null, transcript: null })
    expect(b.updates).toEqual([])
  })

  it('skips a media URL outside this account\'s chat-media folder', async () => {
    loadAiConfig.mockResolvedValue(config())
    const { db, downloads } = fakeDb(ogg(8))

    const out = await transcribeVoiceNote(db, {
      ...ARGS,
      mediaUrl: MEDIA_URL.replace(`account-${ACCOUNT}`, 'account-someone-else'),
    })

    expect(out.status).toBe('skipped')
    expect(downloads).toEqual([])
  })
})

describe('chatMediaPathFromUrl', () => {
  it('extracts the object path only for this account', () => {
    expect(chatMediaPathFromUrl(MEDIA_URL, ACCOUNT)).toBe(`account-${ACCOUNT}/inbound/wamid_1.ogg`)
    expect(chatMediaPathFromUrl('https://evil.example/a.ogg', ACCOUNT)).toBeNull()
    expect(chatMediaPathFromUrl('not a url', ACCOUNT)).toBeNull()
    // `..` that climbs out of this account's folder is resolved by the
    // URL parser and then fails the folder check.
    expect(
      chatMediaPathFromUrl(
        MEDIA_URL.replace('inbound/', '%2E%2E/account-someone-else/inbound/'),
        ACCOUNT,
      ),
    ).toBeNull()
  })
})
