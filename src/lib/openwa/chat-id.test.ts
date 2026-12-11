import { describe, expect, it } from 'vitest'
import { chatIdForContact, phoneFromChatId } from './chat-id'

describe('chatIdForContact', () => {
  it('builds a c.us id from a formatted phone', () => {
    expect(chatIdForContact({ phone: '+62 811-000', wa_lid: null })).toBe('62811000@c.us')
  })

  it('falls back to the stored lid', () => {
    expect(chatIdForContact({ phone: null, wa_lid: '123@lid' })).toBe('123@lid')
  })

  it('prefers phone over lid', () => {
    expect(chatIdForContact({ phone: '62811', wa_lid: '123@lid' })).toBe('62811@c.us')
  })

  it('throws when neither is available', () => {
    expect(() => chatIdForContact({ phone: null, wa_lid: null })).toThrow()
    expect(() => chatIdForContact({ phone: '--', wa_lid: '' })).toThrow()
  })
})

describe('phoneFromChatId', () => {
  it('returns digits for c.us ids', () => {
    expect(phoneFromChatId('62811@c.us')).toBe('62811')
  })

  it('returns null for lid and other ids', () => {
    expect(phoneFromChatId('123@lid')).toBeNull()
    expect(phoneFromChatId('123@g.us')).toBeNull()
  })
})
