import type { TemplatePayload } from '@/lib/whatsapp/template-validators'

/**
 * Templates on an OpenWA account (spec 5.6) are saved text snippets sent
 * as plain text: body + variables only. Header (text or media), footer
 * and buttons are dropped before validation and storage, including the
 * header sample.
 */
export function toOpenwaTemplatePayload(payload: TemplatePayload): TemplatePayload {
  const sample = payload.sample_values?.body ? { body: payload.sample_values.body } : undefined
  return {
    ...payload,
    header_type: undefined,
    header_content: undefined,
    header_media_url: undefined,
    header_handle: undefined,
    footer_text: undefined,
    buttons: undefined,
    sample_values: sample,
  }
}
