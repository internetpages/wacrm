/** WhatsApp chat id helpers for the OpenWA gateway. */

export function chatIdForContact(c: { phone: string | null; wa_lid: string | null }): string {
  const digits = (c.phone ?? '').replace(/\D/g, '')
  if (digits) return `${digits}@c.us`
  if (c.wa_lid) return c.wa_lid
  throw new Error('Contact has no phone number or WhatsApp lid to address')
}

export function phoneFromChatId(chatId: string): string | null {
  const m = /^(\d+)@c\.us$/.exec(chatId)
  return m ? m[1] : null
}
