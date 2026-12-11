import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

// ============================================================
// OpenWA accounts: the send core routes through the OpenWA gateway
// and never touches Meta (no credential decrypt, no Meta sender, no
// phone-variant retry), then persists exactly as the Meta path does
// with the OpenWA message id.
// ============================================================

const h = vi.hoisted(() => ({
  decrypt: vi.fn((v: string) => v),
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text' })),
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.tpl' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.btn' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list' })),
  menuUpsert: vi.fn(async () => ({ error: null })),
  applyPendingMessageStatuses: vi.fn(async () => []),
  client: {
    sendText: vi.fn(async () => ({ messageId: 'owa-1' })),
    sendMedia: vi.fn(async () => ({ messageId: 'owa-media-1' })),
    react: vi.fn(async () => undefined),
    typing: vi.fn(async () => undefined),
  },
}));

vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: h.sendTextMessage,
  sendTemplateMessage: h.sendTemplateMessage,
  sendMediaMessage: h.sendMediaMessage,
  sendInteractiveButtons: h.sendInteractiveButtons,
  sendInteractiveList: h.sendInteractiveList,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: h.decrypt,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'openwa_menu_prompts') return { upsert: h.menuUpsert };
      // flow_runs pause-on-agent-send
      return {
        update: () => ({
          eq: () => ({ eq: () => ({ eq: async () => ({ error: null }) }) }),
        }),
      };
    },
  }),
}));

vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyPendingMessageStatuses: h.applyPendingMessageStatuses,
}));

vi.mock('@/lib/openwa/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createOpenwaClient: () => h.client,
}));

import { sendMessageToConversation, SendMessageError } from './send-message';

interface Captured {
  message?: Record<string, unknown>;
  conversation?: Record<string, unknown>;
  adoptedMessage?: Record<string, unknown>;
}

const OPENWA_READY = {
  channel: 'openwa',
  openwa_session_id: 'sess-1',
  openwa_status: 'ready',
};

function openwaDb(opts: {
  captured: Captured;
  configRow?: Record<string, unknown>;
  contact?: Record<string, unknown>;
  templateRows?: unknown[];
  parent?: Record<string, unknown> | null;
  /** The messages insert hits the unique index on a row the echo stored. */
  echoConflict?: boolean;
}): SupabaseClient {
  const contact = opts.contact ?? {
    id: 'ct-1',
    phone: '+15551234567',
    wa_user_id: null,
    wa_lid: null,
  };
  return {
    from(table: string) {
      let op = 'select';
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        insert: (row: Record<string, unknown>) => {
          op = 'insert';
          if (table === 'messages') opts.captured.message = row;
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          op = 'update';
          if (table === 'conversations') opts.captured.conversation = row;
          if (table === 'messages') opts.captured.adoptedMessage = row;
          return builder;
        },
        maybeSingle: async () => {
          if (table === 'messages' && op === 'update') {
            return { data: { id: 'msg-echo', ...opts.captured.adoptedMessage }, error: null };
          }
          if (table === 'whatsapp_config') {
            return { data: opts.configRow ?? OPENWA_READY, error: null };
          }
          if (table === 'messages') {
            return { data: opts.parent ?? null, error: null };
          }
          return { data: null, error: null };
        },
        single: async () => {
          if (table === 'messages' && op === 'insert' && opts.echoConflict) {
            return {
              data: null,
              error: { code: '23505', message: 'duplicate key value violates unique constraint' },
            };
          }
          if (table === 'conversations') {
            return { data: { id: 'cv-1', contact }, error: null };
          }
          if (table === 'whatsapp_config') {
            throw new Error('Meta credentials must not be loaded for OpenWA');
          }
          if (table === 'messages') {
            return { data: { id: 'msg-1' }, error: null };
          }
          return { data: null, error: null };
        },
        then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
          resolve({
            data: table === 'message_templates' ? (opts.templateRows ?? []) : [],
            error: null,
          }),
      };
      return builder;
    },
  } as unknown as SupabaseClient;
}

function expectNoMeta() {
  expect(h.decrypt).not.toHaveBeenCalled();
  expect(h.sendTextMessage).not.toHaveBeenCalled();
  expect(h.sendTemplateMessage).not.toHaveBeenCalled();
  expect(h.sendMediaMessage).not.toHaveBeenCalled();
  expect(h.sendInteractiveButtons).not.toHaveBeenCalled();
  expect(h.sendInteractiveList).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('sendMessageToConversation — OpenWA channel', () => {
  it('openwa text send persists row with OpenWA message id', async () => {
    const captured: Captured = {};
    const result = await sendMessageToConversation(
      openwaDb({ captured }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi', senderId: 'user-1' }
    );

    expect(result).toEqual({ messageId: 'msg-1', whatsappMessageId: 'owa-1' });
    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ chatId: '15551234567@c.us', text: 'hi' })
    );
    expect(captured.message).toMatchObject({
      conversation_id: 'cv-1',
      sender_type: 'agent',
      sender_id: 'user-1',
      content_type: 'text',
      content_text: 'hi',
      message_id: 'owa-1',
      status: 'sent',
    });
    expect(captured.conversation?.last_message_text).toBe('hi');
    expect(h.applyPendingMessageStatuses).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'owa-1'
    );
    expectNoMeta();
  });

  it('openwa send whose echo stored the row first takes it over instead of failing', async () => {
    const captured: Captured = {};
    const result = await sendMessageToConversation(
      openwaDb({ captured, echoConflict: true }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi', senderId: 'user-1' }
    );

    expect(result).toEqual({ messageId: 'msg-echo', whatsappMessageId: 'owa-1' });
    expect(captured.adoptedMessage).toMatchObject({
      conversation_id: 'cv-1',
      sender_type: 'agent',
      sender_id: 'user-1',
      content_text: 'hi',
      message_id: 'owa-1',
    });
  });

  it('openwa template send goes out as rendered text', async () => {
    const captured: Captured = {};
    await sendMessageToConversation(
      openwaDb({
        captured,
        templateRows: [
          {
            id: 'tpl-1',
            user_id: 'u-1',
            name: 'order_update',
            category: 'Utility',
            language: 'en',
            body_text: 'Your order {{1}} ships on {{2}}',
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );

    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ text: 'Your order A123 ships on Friday' })
    );
    expect(captured.message).toMatchObject({
      content_type: 'template',
      content_text: 'Your order A123 ships on Friday',
      template_name: 'order_update',
      message_id: 'owa-1',
    });
    expectNoMeta();
  });

  it('openwa template with no local body is rejected before sending', async () => {
    const captured: Captured = {};
    const err = await sendMessageToConversation(
      openwaDb({ captured, templateRows: [] }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'template', templateName: 'never_synced' }
    ).catch((e) => e);
    expect(err).toBeInstanceOf(SendMessageError);
    expect(err.status).toBe(400);
    expect(h.client.sendText).not.toHaveBeenCalled();
    expect(captured.message).toBeUndefined();
  });

  it('openwa interactive send stores menu prompt and menu text', async () => {
    const captured: Captured = {};
    const payload = {
      kind: 'buttons' as const,
      body: 'Pick one',
      buttons: [
        { id: 'sales', title: 'Sales' },
        { id: 'support', title: 'Support' },
      ],
    };
    await sendMessageToConversation(openwaDb({ captured }), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'interactive',
      interactivePayload: payload,
    });

    const menu = 'Pick one\n\n1. Sales\n2. Support';
    expect(h.menuUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: 'cv-1',
        account_id: 'acct-1',
        options: [
          { id: 'sales', title: 'Sales' },
          { id: 'support', title: 'Support' },
        ],
      }),
      { onConflict: 'conversation_id' }
    );
    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ text: menu })
    );
    expect(captured.message).toMatchObject({
      content_type: 'interactive',
      content_text: menu,
      interactive_payload: payload,
      message_id: 'owa-1',
    });
    expectNoMeta();
  });

  it('openwa media send passes kind, url and caption', async () => {
    const captured: Captured = {};
    await sendMessageToConversation(openwaDb({ captured }), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'image',
      mediaUrl: 'https://cdn.example.com/a.png',
      contentText: 'look',
    });
    expect(h.client.sendMedia).toHaveBeenCalledWith(
      'sess-1',
      'image',
      expect.objectContaining({
        chatId: '15551234567@c.us',
        url: 'https://cdn.example.com/a.png',
        caption: 'look',
      })
    );
    expect(captured.message).toMatchObject({
      content_type: 'image',
      media_url: 'https://cdn.example.com/a.png',
      message_id: 'owa-media-1',
    });
    expectNoMeta();
  });

  it('openwa reply quotes the parent OpenWA message id', async () => {
    const captured: Captured = {};
    await sendMessageToConversation(
      openwaDb({
        captured,
        parent: { message_id: 'owa-parent', conversation_id: 'cv-1' },
      }),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'yes',
        replyToMessageId: 'msg-parent',
      }
    );
    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ quotedMessageId: 'owa-parent' })
    );
    expect(captured.message?.reply_to_message_id).toBe('msg-parent');
  });

  it('openwa reaches a lid-only contact (no phone, no BSUID)', async () => {
    const captured: Captured = {};
    await sendMessageToConversation(
      openwaDb({
        captured,
        contact: { id: 'ct-1', phone: '', wa_user_id: null, wa_lid: '123456@lid' },
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );
    expect(h.client.sendText).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ chatId: '123456@lid' })
    );
  });

  it('openwa not connected maps to SendMessageError not_connected 409', async () => {
    const captured: Captured = {};
    const err = await sendMessageToConversation(
      openwaDb({
        captured,
        configRow: { ...OPENWA_READY, openwa_status: 'disconnected' },
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    ).catch((e) => e);

    expect(err).toBeInstanceOf(SendMessageError);
    expect(err.code).toBe('not_connected');
    expect(err.status).toBe(409);
    expect(err.message).toBe('WhatsApp number is not connected');
    expect(h.client.sendText).not.toHaveBeenCalled();
    expect(captured.message).toBeUndefined();
    expectNoMeta();
  });

  it('openwa gateway failure maps to a 502 and persists nothing', async () => {
    const captured: Captured = {};
    h.client.sendText.mockRejectedValueOnce(new Error('gateway down'));
    const err = await sendMessageToConversation(openwaDb({ captured }), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'hi',
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SendMessageError);
    expect(err.status).toBe(502);
    expect(err.message).toMatch(/gateway down/);
    expect(captured.message).toBeUndefined();
  });
});
