import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import type { MessageTemplate } from '@/types';

vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));

import { Step4ScheduleSend } from './step4-schedule-send';

// The wizard must not send before it knows the account's channel: until
// then it cannot tell the Meta send loop from the OpenWA hand-off.

const template = { id: 'tpl-1', name: 'promo', language: 'en_US', body_text: 'Hi' } as unknown as MessageTemplate;

function sendButton(sendDisabled: boolean) {
  const out = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
      <Step4ScheduleSend
        name="Spring sale"
        onNameChange={() => {}}
        template={template}
        audience={{ type: 'all' }}
        onSend={() => {}}
        onBack={() => {}}
        isProcessing={false}
        progress={0}
        sendDisabled={sendDisabled}
      />
    </NextIntlClientProvider>,
  );
  const label = messages.Broadcasts.wizard.scheduleSend.sendNow;
  const end = out.indexOf(label);
  const start = out.lastIndexOf('<button', end);
  return out.slice(start, end);
}

describe('Step4ScheduleSend send button', () => {
  it('is disabled while the channel is unresolved', () => {
    expect(sendButton(true)).toMatch(/\sdisabled=""/);
  });

  it('is enabled once the channel is known', () => {
    expect(sendButton(false)).not.toMatch(/\sdisabled=""/);
  });
});
