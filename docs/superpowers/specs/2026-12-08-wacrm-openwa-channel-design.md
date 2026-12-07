# WA CRM: wacrm fork with an OpenWA WhatsApp channel — design

Date: 2026-12-08 · Status: reviewed (builder check done, owner questions answered), awaiting approval

## 1. Intent and why

The owner runs a hosting business and Charge Store, and both handle customer
support over WhatsApp. They want one CRM where:

- customers message on WhatsApp and an AI answers from each business's own
  knowledge base, handing off to a person when it can't answer,
- every customer is stored with their history, tags and notes,
- routine conversations run through automated flows.

Later the same CRM is sold to client businesses as a subscription, each client
with its own number, data, knowledge base and flows.

Decided in conversation:

- **Base:** fork [ArnasDon/wacrm](https://github.com/ArnasDon/wacrm) (MIT,
  Next.js 16 + Supabase). It already has the shared inbox, contacts,
  pipelines, automations, flows, AI auto-reply with knowledge base and handoff,
  and accounts with roles, each isolated by Postgres RLS.
- **WhatsApp connection:** option A, [rmyndharis/OpenWA](https://github.com/rmyndharis/OpenWA)
  (MIT, unofficial WhatsApp Web clients). The owner accepts the ban risk for
  themselves and for clients.
- **Rejected:** Chatwoot + OpenWA (AI/knowledge base is under Chatwoot's
  enterprise licence, no pipelines, Ruby stack harder to rebrand); building
  from scratch (months duplicating wacrm); Dify / n8n / Typebot as parts of the
  product (their licences forbid multi-tenant resale without a commercial
  licence).

## 2. Goals, non-goals, anti-goals

**Goals (phase 1 — own businesses)**

1. A wacrm account can connect a WhatsApp number through OpenWA by scanning a
   QR code in Settings, instead of entering Meta Cloud API credentials.
2. Inbound OpenWA messages (text, media, reactions) land in the inbox, create
   or match contacts and conversations, and trigger the same flows,
   automations, AI auto-reply and outgoing webhooks that Meta messages do.
3. Everything that sends — inbox composer, public API `/api/v1/messages`, AI
   auto-reply, automations, flows, reactions, typing indicator — sends through
   OpenWA for an OpenWA account.
4. Delivery and read status (ticks) update from OpenWA `message.ack`.
5. Hosting business and Charge Store run as two separate wacrm accounts.

**Goals (phase 2 — clients on subscription; designed for now, built later)**

6. Many client accounts share one wacrm deployment and one (or a few) OpenWA
   instances, one OpenWA session per client number.
7. Subscription billing and plan limits (numbers, AI replies, seats).
8. Client-facing branding of the product (name, logo, domain).

**Non-goals**

- Removing the Meta Cloud API channel. It stays, untouched, as a per-account
  alternative (a client who refuses the ban risk can use it).
- Changing wacrm's AI, knowledge base, pipelines or automation builder beyond
  what the channel needs.
- Groups, channels, statuses, calls, polls from OpenWA. Phase 1 handles
  1:1 chats only; group messages are ignored.

**Anti-goals (would be a failure even if it works)**

- A change to an OpenWA account leaking into another account's data
  (cross-tenant access). Every new table and route keeps wacrm's RLS model.
- Patterns that get numbers banned fast: unpaced bulk broadcasts to cold
  numbers on an OpenWA account. Broadcasts on OpenWA must be paced and capped.
- A fork so far from upstream that wacrm's fixes can no longer be merged. Keep
  the OpenWA work in new files plus narrow seams in existing ones.

## 3. Constraints

- **Ban risk** (OpenWA README): dedicated numbers only, warm-up, pacing,
  no cold blasts. The UI must tell an account owner this before they connect.
- **OpenWA needs its own server**: Docker, Chromium per session on the
  `whatsapp-web.js` engine (~300–500 MB RAM per session) or `baileys`
  (~30–80 MB, higher ban risk). wacrm itself runs on any Node host + Supabase.
- **OpenWA is multi-session, not multi-tenant.** Tenancy lives in wacrm: one
  OpenWA session per wacrm account, created and controlled only by the wacrm
  server with an OpenWA admin key that never reaches the browser.
- **Meta-only concepts** in wacrm that have no OpenWA equivalent:
  Meta-approved templates (submit/sync/edit/delete), WABA pairing, phone
  registration and health, the 24-hour customer-service window, interactive
  buttons and lists (unreliable on unofficial clients), Meta media ids.
- **License:** both repos MIT; keep their notices.

## 4. Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| Fork wacrm, add OpenWA as a second channel behind a channel interface | Most features already built and tested; work is the connector and channel-aware edges | **Chosen** |
| Chatwoot + OpenWA chatwoot-adapter | Mature inbox; AI/KB paid enterprise, no pipelines, Rails | Rejected |
| Build from scratch on OpenWA | Full control; months of duplicate work | Rejected |

Within the chosen approach, two ways to plug OpenWA in were weighed:

- **Translate OpenWA webhooks into Meta-shaped payloads** and feed the existing
  webhook route. Smallest diff, but every Meta assumption (media ids, access
  tokens, BSUIDs) leaks into OpenWA handling and outbound still needs a switch.
- **Channel interface** (chosen): extract the channel-agnostic part of inbound
  processing and define an outbound `WhatsAppChannel` with a Meta and an
  OpenWA implementation. More upfront refactor, cleaner for phase 2.

## 5. The design

### 5.1 Topology

```
Customer WhatsApp ──► OpenWA (Docker, VPS) ──webhook, HMAC──► wacrm /api/openwa/webhook
                          ▲                                        │
                          └──── REST (X-API-Key, server-side) ◄────┘ send, QR, media
wacrm (Next.js) ◄──► Supabase (Postgres + Auth + Storage, RLS)
```

One OpenWA deployment serves all accounts. wacrm holds one OpenWA admin API
key in server env (`OPENWA_BASE_URL`, `OPENWA_API_KEY`), plus one webhook
signing secret per session.

### 5.2 Data model

- `whatsapp_config` gains `channel TEXT NOT NULL DEFAULT 'meta' CHECK (channel IN ('meta','openwa'))`.
  For `openwa` rows: `openwa_session_id TEXT UNIQUE`, `openwa_webhook_id TEXT`,
  `openwa_status` (mirrors OpenWA's own statuses: `initializing|qr_ready|authenticating|ready|action_required|disconnected|failed`, plus wacrm's `restricted` set from `session.restriction`),
  `openwa_phone TEXT`. Meta-only columns (`phone_number_id`, `access_token`)
  become nullable with a CHECK that they are set when `channel = 'meta'`.
- **The webhook secret goes in a separate table** `openwa_session_secrets`
  (`config_id`, `webhook_secret` encrypted with wacrm's AES-256-GCM helper in
  `src/lib/whatsapp/encryption.ts`) with RLS enabled and **no** policies, so
  only the service role reads it. (Members can read every `whatsapp_config`
  column via `whatsapp_config_select`, migration 017, so the secret can't live
  there.)
- OpenWA's message id is stored in the existing `messages.message_id` column
  (migration 001), so acks and reactions resolve through the existing lookup.
- *Builder's call (marked):* contacts gain `wa_lid TEXT` for OpenWA `@lid`
  senders whose phone can't be resolved. Such contacts are kept (they can be
  replied to via the lid) instead of dropped; when a later payload carries
  `senderPhone` for that lid, the phone is filled in on the same contact. The
  Meta meaning of `wa_user_id` (BSUID) is left untouched.
- *Builder's call (marked):* phase 1 is a fresh install with no existing Meta
  history to migrate. An account's channel can only change while it has no
  conversations.

### 5.3 Connecting a number (Settings → WhatsApp)

1. Owner picks **"Connect with QR (OpenWA)"** or **"Meta Cloud API"**. The
   OpenWA option shows the ban-risk notice and requires a tick to continue.
2. Server creates an OpenWA session named after the account id, registers a
   webhook for `message.received`, `message.sent`, `message.ack`,
   `message.reaction`, `message.revoked`, `session.status`, `session.qr`,
   `session.authenticated`, `session.disconnected`, `session.restriction`
   with a fresh secret, then starts the session.
3. UI polls a wacrm route that proxies `GET /api/sessions/:id/qr` and shows
   the QR; pairing-code login is offered as an alternative.
4. `session.authenticated` (payload `{ sessionId, phone, pushName }`) stores
   the number; `session.status` (payload `{ sessionId, status }`) keeps
   `openwa_status` current, and `ready` counts as connected. Disconnect calls
   OpenWA logout and deletes the session + webhook.

### 5.4 Inbound

- New route `POST /api/openwa/webhook`: verify `X-OpenWA-Signature` (HMAC-SHA256
  over the raw body) against the session's secret, resolve the account from
  `sessionId`, return 200 fast, process.
- Extract the channel-agnostic body of `processMessage` (contact and
  conversation find-or-create, storage, broadcast-reply flag,
  `conversation.created`, flows, automations, AI auto-reply, `message.received`
  outgoing webhook) into `src/lib/inbound/process-inbound.ts` taking a
  normalised `InboundMessage` (`identity`, `kind`, `text`, `media`,
  `reply_to`, `external_id`, `timestamp`). The Meta route and the OpenWA route
  both build that shape and call it. Existing Meta behaviour must not change;
  wacrm's existing webhook tests must still pass.
- Identity: OpenWA chat ids `<digits>@c.us` map to phone numbers; enable
  `RESOLVE_LID_TO_PHONE=true` on OpenWA so `@lid` senders carry `senderPhone`.
  An unresolved `@lid` sender is kept under `wa_lid` (5.2). `message.reaction`
  carries only `senderId`/`chatId`; resolve it through the original message's
  conversation, not the sender.
- Media: OpenWA inlines media as base64 only up to
  `WEBHOOK_MEDIA_INLINE_MAX_BYTES` (default 1 MiB, ~768 KiB effective). Larger
  media arrives as `{ omitted: true, sizeBytes }`; fetch it server-side from
  `GET /api/sessions/:id/messages/:chatId/:messageId/media`. Either way, store
  it in Supabase Storage the way `mirror-inbound-media` does, so the inbox
  never calls OpenWA to render it.
- Ignore group (`@g.us`), status and channel messages in phase 1.
  `fromMe` / `message.sent` handling: recorded, see 5.8 Q2.
- `message.ack` → existing status-update logic; `session.*` → update
  `openwa_status` and show a banner in the inbox when not connected.

### 5.5 Outbound

- `src/lib/whatsapp/channel.ts` defines `WhatsAppChannel`:
  `sendText`, `sendMedia`, `sendReaction`, `sendTypingIndicator`,
  `sendTemplate?`, `sendInteractive?`, plus `capabilities`
  (`templates`, `interactive`, `serviceWindow24h`).
- `getChannelForAccount(accountId)` returns the Meta implementation (wrapping
  today's `meta-api.ts` calls unchanged) or the OpenWA one (calls
  `send-text`, `send-image|video|audio|document`, `react`, `chats/typing`).
- Every caller listed in the appendix switches from importing `meta-api`
  directly to `getChannelForAccount`. Meta-only callers (template submit/sync,
  WABA pairing, phone health, registration) stay Meta-only and are hidden or
  return a clear "not available on QR-connected numbers" for OpenWA accounts.
- OpenWA sends use its idempotency key so retries don't double-send.

### 5.6 Feature behaviour on an OpenWA account

| Feature | Behaviour |
|---|---|
| Inbox send / AI auto-reply / automations text | Works as on Meta |
| 24-hour window | Not enforced; composer never locks; "window" filters hidden |
| Templates | No Meta approval. Templates become saved text snippets with variables, sent as plain text |
| Broadcasts | Allowed as plain text, paced and capped per day; UI warns against cold lists. See 5.6.1 |
| Interactive buttons/lists in flows **and** automations ("wait for reply" steps, `engineSendInteractive` in `src/lib/automations/meta-send.ts`) | Rendered as a numbered text menu; replies "1", "2"… or the option text map to the same reply ids, so existing flows and automations run unchanged |
| Reactions, typing indicator | Supported |
| Phone health, registration, WABA | Replaced by OpenWA session status |

#### 5.6.1 Paced broadcasts (builder's call, marked)

wacrm today sends broadcasts from a loop in the browser tab
(`src/hooks/use-broadcast-sending.ts`) or inside `after()` with
`maxDuration = 60` (`src/app/api/v1/broadcasts/route.ts`). Neither can run a
send every 20+ seconds for hours. For OpenWA accounts, wacrm hands the whole
broadcast to OpenWA's bulk send (`delayBetweenMessages`, with OpenWA's
`SEND_PACING_ENABLED=true` daily cap), because OpenWA is already a
long-running server. Recipients the cap refuses are marked `deferred` and
resubmitted by wacrm's existing cron the next day. Per-recipient status comes
back through `message.ack` / `message.failed`.

**Hosting (builder's call, marked):** wacrm and OpenWA both run on the
owner's own VPS with Docker Compose (long-running Node, not serverless),
against a Supabase project.

### 5.7 Phase 2 outline (designed for, not built in phase 1)

- Self-signup creates an account; billing (provider TBD) gates connecting a
  number and sets plan limits stored per account.
- Usage counters per account: connected numbers, AI replies/month, seats.
- More OpenWA capacity by running several OpenWA instances and storing
  `openwa_instance` per config row.
- Branding via env + a settings table (name, logo, colours, domain).

## 5.8 Owner decisions (2026-12-08)

- **Q1 — separate login per business.** Keep wacrm's one-account-per-user
  model (`idx_accounts_one_per_owner`, migration 017). Hosting business and
  Charge Store are two accounts with two logins; staff serving both get two
  logins. No account switcher.
- **Q2 — record replies sent from the phone.** OpenWA `message.sent`
  (`fromMe`) messages are stored in the conversation as outbound messages.
  De-duplicate against wacrm's own sends by OpenWA message id (wacrm stores
  the id returned by its send before the echo arrives; an echo whose id is
  already stored is skipped). An outbound message that wacrm did not send
  (i.e. typed on the phone) pauses AI auto-reply and flows on that
  conversation, the same as a human handoff, until an agent resumes it.
- **Q3 — one number per account.** Keep `UNIQUE(account_id)` on
  `whatsapp_config`; `getChannelForAccount` stays per account. More numbers =
  more accounts; revisit in phase 2 if plans need it.

## 6. Testing

- Unit tests (vitest, as in wacrm) for: HMAC verification, OpenWA → 
  `InboundMessage` normalisation (text, each media kind, reaction, lid/phone,
  group ignored), channel selection, numbered-menu fallback mapping,
  broadcast pacing.
- Existing wacrm tests for the Meta webhook and send paths must pass
  unchanged after the extraction.
- One manual end-to-end test on a dedicated test number: connect by QR,
  receive, AI reply from knowledge base, handoff, flow menu, ack ticks.

## 7. Left to the builder

- File and function names beyond those above; how to split the `processMessage`
  extraction into commits.
- Polling vs Supabase realtime for the QR screen.
- Exact pacing defaults, within the "≥ 20 s, daily cap" rule.
- OpenWA engine default (recommend `whatsapp-web.js` for lower ban risk).
- Docker Compose for local dev running wacrm + OpenWA together.

## Appendix: every Meta call site and its fate

| File | Uses | Fate |
|---|---|---|
| `src/lib/whatsapp/send-message.ts` | text/media/template/interactive send | Via channel |
| `src/app/api/whatsapp/send/route.ts`, `src/app/api/v1/messages/route.ts` | `send-message` | Inherit channel |
| `src/lib/ai/auto-reply.ts` | `sendTypingIndicator` | Via channel |
| `src/lib/automations/meta-send.ts` | text, template | Via channel |
| `src/lib/flows/meta-send.ts`, `src/lib/flows/engine.ts` | text, interactive | Via channel + numbered fallback |
| `src/lib/flows/validate.ts`, `src/components/interactive/interactive-builder.tsx` | `INTERACTIVE_LIMITS` | Unchanged |
| `src/app/api/whatsapp/react/route.ts` | reaction | Via channel |
| `src/app/api/whatsapp/broadcast/route.ts`, `src/lib/whatsapp/broadcast-core.ts`, `src/lib/whatsapp/broadcast-resume.ts`, `src/app/api/whatsapp/broadcast/[id]/resume/route.ts`, `src/app/api/v1/broadcasts/route.ts`, `src/lib/whatsapp/template-send-builder.ts` | template send, decrypt Meta creds, `deliverBroadcast` | Channel-aware: OpenWA accounts go to OpenWA bulk send (5.6.1); never decrypt Meta creds for them |
| `src/lib/automations/meta-send.ts` (`engineSendInteractive`) | interactive send | Via channel + numbered fallback |
| `src/app/api/whatsapp/webhook/route.ts` | inbound + media | Meta-only; shares `process-inbound` |
| `src/app/api/whatsapp/media/[mediaId]/route.ts`, `src/lib/whatsapp/mirror-inbound-media.ts` | Meta media | Meta-only; OpenWA media stored at ingest |
| `src/app/api/whatsapp/templates/**`, `src/lib/whatsapp/template-header-handle.ts` | template management | Meta-only, hidden for OpenWA |
| `src/app/api/whatsapp/config/**` (incl. `verify-registration/route.ts`), `src/lib/whatsapp/waba-pairing.ts`, `src/lib/whatsapp/wa-identity.ts` | registration, pairing | Meta-only; OpenWA has its own connect routes |
| `src/app/api/whatsapp/health/route.ts` | phone health | Meta-only; OpenWA shows session status |
