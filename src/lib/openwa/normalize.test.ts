import { describe, expect, it } from 'vitest'
import { normalizeOpenwaMessage, type OpenwaMessagePayload } from './normalize'

// `message.received` data, shaped after OpenWA's IncomingMessage
// (src/engine/interfaces/whatsapp-engine.interface.ts) and the event catalog
// row in docs/06-api-specification.md §6.6: id, from, to, chatId, body, type,
// timestamp (epoch seconds), isGroup, kind, fromMe, contact, senderPhone,
// media, quotedMessage.
function payload(over: Partial<OpenwaMessagePayload> = {}): OpenwaMessagePayload {
  return {
    id: 'false_15551230000@c.us_3EB0ABC123',
    from: '15551230000@c.us',
    to: '15559990000@c.us',
    chatId: '15551230000@c.us',
    body: 'hello',
    type: 'text',
    timestamp: 1700000000,
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    contact: { id: '15551230000@c.us', number: '15551230000', pushName: 'Ada' },
    ...over,
  }
}

function message(data: OpenwaMessagePayload) {
  const out = normalizeOpenwaMessage(data)
  if (out.kind !== 'message') throw new Error(`expected a message, got skip: ${out.reason}`)
  return out
}

describe('normalizeOpenwaMessage', () => {
  it('group message is skipped', () => {
    const out = normalizeOpenwaMessage(
      payload({ from: '120363000000000000@g.us', chatId: '120363000000000000@g.us', isGroup: true, kind: 'group' }),
    )
    expect(out.kind).toBe('skip')
    // A non-individual kind is skipped even when isGroup is false (status, channel, broadcast).
    expect(normalizeOpenwaMessage(payload({ chatId: 'status@broadcast', kind: 'status' })).kind).toBe('skip')
  })

  it('fromMe is skipped', () => {
    expect(normalizeOpenwaMessage(payload({ fromMe: true })).kind).toBe('skip')
  })

  it('@lid sender with senderPhone yields phone and lid', () => {
    const out = message(
      payload({ from: '987654321012345@lid', chatId: '987654321012345@lid', senderPhone: '15551230000' }),
    )
    expect(out.msg.identity.phone).toBe('15551230000')
    expect(out.msg.identity.lid).toBe('987654321012345@lid')
    expect(out.chatId).toBe('987654321012345@lid')
  })

  it('@lid sender without senderPhone yields lid only', () => {
    const out = message(payload({ from: '987654321012345@lid', chatId: '987654321012345@lid', senderPhone: null }))
    expect(out.msg.identity.phone).toBe('')
    expect(out.msg.identity.lid).toBe('987654321012345@lid')
  })

  it('maps a c.us sender to its phone, profile name and text body', () => {
    const out = message(payload())
    expect(out.msg.identity).toMatchObject({ phone: '15551230000', lid: null, name: 'Ada', waUserId: null })
    expect(out.msg.externalId).toBe('false_15551230000@c.us_3EB0ABC123')
    expect(out.msg.messageType).toBe('text')
    expect(out.body).toBe('hello')
    expect(out.media).toBeNull()
  })

  it('quoted message sets replyToExternalId', () => {
    const out = message(payload({ quotedMessage: { id: 'true_15551230000@c.us_3EB0QUOTED', body: 'earlier' } }))
    expect(out.msg.replyToExternalId).toBe('true_15551230000@c.us_3EB0QUOTED')
    expect(message(payload()).msg.replyToExternalId).toBeNull()
  })

  it('epoch seconds become ISO timestamp', () => {
    // InboundMessage.timestamp is Unix seconds as a string; processInbound
    // turns it into the row's ISO created_at. Seconds must not be read as ms.
    const out = message(payload({ timestamp: 1700000000 }))
    expect(out.msg.timestamp).toBe('1700000000')
    expect(new Date(Number(out.msg.timestamp) * 1000).toISOString()).toBe('2023-11-14T22:13:20.000Z')
    expect(message(payload({ timestamp: undefined })).msg.timestamp).toBeNull()
  })

  it('carries inline and omitted media, and maps voice to audio', () => {
    const inline = message(
      payload({ type: 'image', body: 'caption', media: { mimetype: 'image/jpeg', data: 'aGVsbG8=' } }),
    )
    expect(inline.media).toEqual({ inline: { mimetype: 'image/jpeg', data: 'aGVsbG8=' } })

    const omitted = message(
      payload({
        type: 'document',
        body: '',
        media: { mimetype: 'application/pdf', filename: 'invoice.pdf', omitted: true, sizeBytes: 5_000_000 },
      }),
    )
    expect(omitted.media).toEqual({
      omitted: true,
      mimetype: 'application/pdf',
      filename: 'invoice.pdf',
      sizeBytes: 5_000_000,
    })

    expect(message(payload({ type: 'voice', media: { mimetype: 'audio/ogg; codecs=opus', data: 'AA==' } })).msg.messageType).toBe('audio')
  })
})
