import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'

export interface NumberedOption {
  id: string
  title: string
}

/**
 * OpenWA cannot send native buttons/lists, so interactive payloads are
 * rendered as a numbered text menu the contact answers with "2" or a title.
 */
export function renderNumberedMenu(p: InteractiveMessagePayload): { text: string; options: NumberedOption[] } {
  const options: NumberedOption[] =
    p.kind === 'buttons'
      ? p.buttons.map((b) => ({ id: b.id, title: b.title }))
      : p.sections.flatMap((s) => s.rows.map((r) => ({ id: r.id, title: r.title })))

  let text = `${p.body}\n\n${options.map((o, i) => `${i + 1}. ${o.title}`).join('\n')}`
  if (p.footer) text += `\n\n${p.footer}`
  return { text, options }
}

export function matchNumberedReply(text: string, options: NumberedOption[]): string | null {
  const t = text.trim()
  if (!t) return null
  if (/^\d+$/.test(t)) {
    const n = Number(t)
    return n >= 1 && n <= options.length ? options[n - 1].id : null
  }
  const lower = t.toLowerCase()
  return options.find((o) => o.title.trim().toLowerCase() === lower)?.id ?? null
}
