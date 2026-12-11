import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// AI auto-reply on an OpenWA account: the typing indicator goes through
// the OpenWA gateway to the contact's chat and never loads Meta
// credentials. The reply itself goes through engineSendText, which is
// channel-aware (covered in flows/meta-send.openwa.test.ts).

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  openwaSendTyping: vi.fn(),
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))
vi.mock('@/lib/openwa/send', () => ({ openwaSendTyping: h.openwaSendTyping }))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () =>
          Promise.resolve({
            data: table === 'messages' ? [{ message_id: 'in-1' }] : [],
            error: null,
          }),
        maybeSingle: () => {
          if (table === 'whatsapp_config') {
            return Promise.resolve({ data: { channel: 'openwa' }, error: null })
          }
          if (table === 'contacts') {
            return Promise.resolve({
              data: { phone: '15551234567', wa_lid: null },
              error: null,
            })
          }
          return Promise.resolve({
            data: { assigned_agent_id: null, ai_autoreply_disabled: false, ai_reply_count: 0 },
            error: null,
          })
        },
        update: () => {
          const result = Promise.resolve({ error: null })
          return { eq: () => Object.assign(result, { is: () => result }) }
        },
      }
      return chain
    },
    rpc: () => Promise.resolve({ data: true, error: null }),
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

function aiConfig(): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    embeddingsProvider: 'openai',
    transcribeVoiceNotes: true,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'owa-1' })
  h.openwaSendTyping.mockResolvedValue(undefined)
})

describe('dispatchInboundToAiReply — OpenWA typing indicator', () => {
  it('types into the contact chat through OpenWA, not Meta', async () => {
    await dispatchInboundToAiReply({
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      configOwnerUserId: 'user-1',
      inboundMessageId: 'in-1',
    })

    expect(h.openwaSendTyping).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'acct-1',
      contact: { phone: '15551234567', wa_lid: null },
    })
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!', aiGenerated: true }),
    )
  })
})
