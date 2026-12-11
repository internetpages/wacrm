import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import messages from '../../../messages/en.json';
import type { WhatsAppConfig } from '@/types';
import { OpenwaConnect } from './openwa-connect';

// The QR connect card shown before an account switches to OpenWA. Spec
// 5.2: the switch drops a saved Meta config, so the card must say so
// before the ban-risk tick, and say how to switch back.

const t = messages.Settings.whatsapp.openwa;

function render(config: Partial<WhatsAppConfig> | null) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
      <OpenwaConnect config={config as WhatsAppConfig | null} canEdit onChanged={() => {}} />
    </NextIntlClientProvider>,
  );
}

const html = (s: string) => s.replace(/&/g, '&amp;').replace(/'/g, '&#x27;');

describe('OpenwaConnect before connecting', () => {
  it('warns that saved Meta credentials are removed, before the risk tick, and says how to switch back', () => {
    const out = render({ channel: 'meta', phone_number_id: '111222333', openwa_session_id: null });

    const warning = out.indexOf(html(t.metaCredsWarning));
    const hint = out.indexOf(html(t.switchBackHint));
    const tick = out.indexOf(html(t.riskAccept));
    expect(warning).toBeGreaterThan(-1);
    expect(hint).toBeGreaterThan(-1);
    expect(tick).toBeGreaterThan(-1);
    expect(warning).toBeLessThan(tick);
    expect(hint).toBeLessThan(tick);
  });

  it('an account with no Meta config gets the switch-back hint but no credentials warning', () => {
    const out = render(null);

    expect(out).not.toContain(html(t.metaCredsWarning));
    expect(out).toContain(html(t.switchBackHint));
  });
});
