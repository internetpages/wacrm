# wacrm + OpenWA Channel (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A fork of wacrm where an account connects a WhatsApp number by QR code through OpenWA, and inbox, AI auto-reply, flows, automations, reactions and broadcasts work over that number.

**Architecture:** wacrm stays the CRM; OpenWA is a separate long-running gateway. wacrm holds tenancy: one OpenWA session per wacrm account, created and driven server-side with one OpenWA admin key. Outbound sends branch on the account's channel at each existing send seam (Meta code paths unchanged); inbound OpenWA webhooks are normalised and fed through the same processing the Meta webhook uses, extracted into a shared module.

**Tech Stack:** Next.js 16 (App Router), React 19, TypeScript, Supabase (Postgres + RLS + Storage), vitest, OpenWA REST API + HMAC webhooks, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-08-wacrm-openwa-channel-design.md`

## Global Constraints

- Meta Cloud API behaviour must not change: every existing wacrm test passes unchanged after every task.
- Gate per task: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` all pass. Tasks 1 and 11 also run `docker compose build` (spec §5.6.1 hosting: Docker Compose on the owner's VPS).
- OpenWA admin key (`OPENWA_API_KEY`) and base URL (`OPENWA_BASE_URL`) are server env only; never sent to the browser, never in a `NEXT_PUBLIC_*` var.
- Webhook secrets live only in `openwa_session_secrets` (RLS on, no policies), encrypted with `encrypt()` from `src/lib/whatsapp/encryption.ts`.
- OpenWA session name: `wacrm-<accountId>` (OpenWA allows 3–50 chars, `[a-zA-Z0-9-]`).
- One number per account: keep `whatsapp_config_account_id_key UNIQUE (account_id)` (spec 5.8 Q3).
- Phase 1 ignores group (`@g.us`), status and channel messages (spec 5.4).
- Broadcast pacing on OpenWA: ≥ 20 s between messages, daily cap via OpenWA `SEND_PACING_ENABLED=true` (spec 5.6.1).
- OpenWA engine default `whatsapp-web.js`; OpenWA env `RESOLVE_LID_TO_PHONE=true` (spec 5.4, §7).
- An account's channel may change only while it has no conversations (spec 5.2).
- New migrations are numbered from `061_`; next free number at write time.
- External ids (session ids, webhook ids) come from env or the DB, never hard-coded in config; tests use fixture ids local to the test.

## Review Focus

1. **Echo arrives before wacrm stores its own send.** OpenWA can fire `message.sent` before `sendMessageToConversation` inserts the row (it inserts after the Meta/OpenWA call returns). Expected: wacrm's own send is never recorded twice and never pauses AI. Test in Task 8 (`echo for an id stored during the grace window is skipped`).
2. **Customer replies "2" with no menu outstanding**, or a stale menu older than 24 h. Expected: treated as plain text "2", no flow advance. Test in Task 7 (`plain digit without an open menu stays text`).
3. **Webhook delivered twice** (OpenWA retries with the same `idempotencyKey`). Expected: one message row. Test in Task 7 (`redelivered message.received stores one row`), relying on `idx_messages_conversation_message_id`.
4. **Session drops mid-day** (`session.disconnected`, `failed`, or restriction). Expected: config status updates and sends fail with a clear "number not connected" error, not a 500. Test in Task 4 (`send on a disconnected session throws not_connected`) and Task 7 (`session.disconnected marks config disconnected`).
5. **Large inbound media** over the inline limit (`media.omitted: true`). Expected: fetched from OpenWA and stored in `chat-media`; never a blank bubble. Test in Task 7 (`omitted media is fetched and mirrored`).

---

## File Structure

| File | Responsibility |
|---|---|
| `supabase/migrations/061_openwa_channel.sql` | channel columns, `openwa_session_secrets`, `contacts.wa_lid`, `openwa_menu_prompts` |
| `src/lib/openwa/client.ts` | Typed OpenWA REST client (fetch), no DB |
| `src/lib/openwa/signature.ts` | HMAC verify of `X-OpenWA-Signature` |
| `src/lib/openwa/chat-id.ts` | contact ↔ OpenWA chat id mapping |
| `src/lib/openwa/menu.ts` | numbered-menu render + reply matching (pure) |
| `src/lib/openwa/account.ts` | `getAccountChannel`, `loadOpenwaSession` (DB) |
| `src/lib/openwa/send.ts` | OpenWA senders used at each send seam (text, media, interactive-as-menu, reaction, typing) |
| `src/lib/openwa/normalize.ts` | OpenWA webhook payload → `InboundMessage` (pure) |
| `src/lib/openwa/events.ts` | handlers for ack/failed/reaction/revoked/session/echo events |
| `src/lib/inbound/process-inbound.ts` | channel-agnostic inbound pipeline extracted from the Meta webhook |
| `src/lib/inbound/types.ts` | `InboundMessage`, `ParsedContent` |
| `src/app/api/openwa/webhook/route.ts` | OpenWA webhook endpoint |
| `src/app/api/openwa/connect/route.ts`, `.../qr/route.ts`, `.../pairing-code/route.ts`, `.../disconnect/route.ts` | connect lifecycle |
| `src/components/settings/openwa-connect.tsx` | QR connect UI |
| `docker-compose.openwa.yml`, `docs/openwa.md` | running wacrm + OpenWA together |

---

### Task 1: Fork, local setup, green baseline

**Files:** none changed in wacrm except adding the spec and plan.

- [ ] **Step 1: Fork on GitHub**
Run: `gh repo fork ArnasDon/wacrm --clone=false`
Expected: `<user>/wacrm` created.

- [ ] **Step 2: Turn the project folder into the fork checkout**
In `D:\OneDrive\Desktop\wa-crm` (already holds `docs/superpowers/`): `git init -b main`, `git remote add origin https://github.com/<user>/wacrm.git`, `git remote add upstream https://github.com/ArnasDon/wacrm.git`, `git fetch origin`, `git checkout -t origin/main`. If OneDrive sync of `node_modules` is a problem, the owner may move the folder out of OneDrive first; the plan does not depend on the path.

- [ ] **Step 3: Install and run the baseline gate**
Run: `npm ci && npm run lint && npm run typecheck && npm test && npm run build && docker compose build`
Expected: all pass on unmodified upstream. Record the test count.

- [ ] **Step 4: Commit spec and plan on a branch**
```bash
git checkout -b feat/openwa-channel
git add docs/superpowers
git commit -m "docs: OpenWA channel design and plan"
```

---

### Task 2: Database migration

**Files:**
- Create: `supabase/migrations/061_openwa_channel.sql`
- Modify: `supabase/ci/verify-schema.sql` (add the new objects to whatever it asserts, following its existing pattern)
- Modify: `src/types/index.ts` (`WhatsAppConfig`, `Contact` types)

**Interfaces:**
- Produces (SQL): `whatsapp_config.channel TEXT NOT NULL DEFAULT 'meta' CHECK (channel IN ('meta','openwa'))`; `openwa_session_id TEXT UNIQUE`, `openwa_webhook_id TEXT`, `openwa_status TEXT CHECK (openwa_status IN ('created','initializing','qr_ready','authenticating','ready','action_required','disconnected','failed','restricted'))`, `openwa_phone TEXT`; `phone_number_id` and `access_token` become nullable with `CHECK (channel <> 'meta' OR (phone_number_id IS NOT NULL AND access_token IS NOT NULL))`. Table `openwa_session_secrets(config_id UUID PRIMARY KEY REFERENCES whatsapp_config(id) ON DELETE CASCADE, webhook_secret TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`, RLS enabled, no policies. `contacts.wa_lid TEXT` + partial unique index `(account_id, wa_lid) WHERE wa_lid IS NOT NULL`. Table `openwa_menu_prompts(conversation_id UUID PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE, account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, options JSONB NOT NULL, sent_at TIMESTAMPTZ NOT NULL DEFAULT now())`, RLS enabled, no policies (service role only).
- Produces (TS): `type WhatsAppChannel = 'meta' | 'openwa'`; `WhatsAppConfig` gains `channel`, `openwa_session_id`, `openwa_status`, `openwa_phone` (nullable); `phone_number_id` / `access_token` become `string | null`; `Contact` gains `wa_lid: string | null`.

- [ ] **Step 1: Write the migration** with the objects above, `IF NOT EXISTS` style like neighbouring migrations. Existing rows keep `channel = 'meta'` via the default (spec: fresh install; no other back-fill needed).
- [ ] **Step 2: Apply it to a local Supabase** (`supabase db reset` or the repo's documented path) and run `supabase/ci/verify-schema.sql`. Expected: no errors.
- [ ] **Step 3: Update types; fix every type error the nullable `phone_number_id`/`access_token` causes** by asserting non-null only inside Meta-only code paths (they read `channel = 'meta'` rows).
- [ ] **Step 4: Gate** (lint, typecheck, test, build). Expected: pass, same test count as Task 1.
- [ ] **Step 5: Commit** `feat(db): OpenWA channel schema`

---

### Task 3: OpenWA REST client and signature check

**Files:**
- Create: `src/lib/openwa/client.ts`, `src/lib/openwa/signature.ts`
- Test: `src/lib/openwa/client.test.ts`, `src/lib/openwa/signature.test.ts`

**Interfaces:**
- Produces:
  - `class OpenwaError extends Error { status: number; code: string | null }`
  - `createOpenwaClient(opts?: { baseUrl?: string; apiKey?: string; fetchImpl?: typeof fetch }): OpenwaClient` — defaults from `process.env.OPENWA_BASE_URL` / `OPENWA_API_KEY`; throws if missing.
  - `OpenwaClient` methods (all send `X-API-Key`):
    - `createSession(name: string): Promise<{ id: string }>` → `POST /api/sessions`
    - `startSession(id): Promise<void>` → `POST /api/sessions/:id/start`
    - `getQr(id): Promise<{ qr: string | null; status: string }>` → `GET /api/sessions/:id/qr`
    - `requestPairingCode(id, phone: string): Promise<{ code: string }>` → `POST /api/sessions/:id/pairing-code`
    - `logout(id)`, `deleteSession(id)`
    - `createWebhook(id, args: { url: string; events: string[]; secret: string }): Promise<{ id: string }>` → `POST /api/sessions/:id/webhooks`
    - `deleteWebhook(sessionId, webhookId)`
    - `sendText(id, args: { chatId: string; text: string; quotedMessageId?: string; idempotencyKey: string }): Promise<{ messageId: string }>`
    - `sendMedia(id, kind: 'image'|'video'|'audio'|'document', args: { chatId; url; caption?; filename?; idempotencyKey }): Promise<{ messageId: string }>`
    - `react(id, args: { chatId; messageId; reaction: string }): Promise<void>`
    - `typing(id, chatId: string): Promise<void>` → `POST /api/sessions/:id/chats/typing`
    - `getMessageMedia(id, chatId, messageId): Promise<{ mimetype: string; data: string; filename?: string }>`
    - `sendBulk(id, args: { messages: { chatId: string; text: string }[]; delayBetweenMessages: number }): Promise<{ batchId: string }>` (max 100 items; throw if more)
  - `verifyOpenwaSignature(rawBody: string, header: string | null, secret: string): boolean` — header form `sha256=<hex>`, constant-time compare.
- Request body field names: copy from OpenWA `docs/06-api-specification.md` §6.4 (the route sections above); the global ValidationPipe rejects unknown fields with 400.

- [ ] **Step 1: Write failing tests** (fetch mocked via `fetchImpl`):
  - `sendText posts to send-text with api key and idempotency header` — asserts URL `${base}/api/sessions/s1/messages/send-text`, header `X-API-Key: k`, header `Idempotency-Key: key-1`, returns `{ messageId: 'm1' }` from a 201 `{ messageId: 'm1', timestamp: 1 }`.
  - `non-2xx throws OpenwaError with status and code` — 409 body `{ error: { code: 'SESSION_NOT_READY' } }` → `OpenwaError` status 409, code `'SESSION_NOT_READY'`.
  - `sendBulk rejects more than 100 messages` — throws before calling fetch.
  - `createOpenwaClient throws without env`.
  - `verifyOpenwaSignature accepts the correct sha256 header`, `rejects a wrong secret`, `rejects null header`, `rejects header without sha256= prefix`.
- [ ] **Step 2: Run** `npx vitest run src/lib/openwa` → FAIL (modules missing).
- [ ] **Step 3: Implement** both files.
- [ ] **Step 4: Run** → PASS. Gate.
- [ ] **Step 5: Commit** `feat(openwa): REST client and webhook signature`

---

### Task 4: Account channel lookup, chat ids, menu, and OpenWA senders

**Files:**
- Create: `src/lib/openwa/account.ts`, `src/lib/openwa/chat-id.ts`, `src/lib/openwa/menu.ts`, `src/lib/openwa/send.ts`
- Test: `src/lib/openwa/chat-id.test.ts`, `menu.test.ts`, `send.test.ts`

**Interfaces:**
- Consumes: `OpenwaClient` (Task 3), `InteractiveMessagePayload` from `src/lib/whatsapp/interactive.ts`.
- Produces:
  - `getAccountChannel(db: SupabaseClient, accountId: string): Promise<WhatsAppChannel>` — reads `whatsapp_config.channel`; `'meta'` when no row (keeps today's "not configured" errors on the Meta path).
  - `loadOpenwaSession(db, accountId): Promise<{ sessionId: string; status: string | null }>` — throws `OpenwaNotConnectedError` (exported, `code = 'not_connected'`) when no session id or status not `'ready'`.
  - `chatIdForContact(c: { phone: string | null; wa_lid: string | null }): string` — `<digits>@c.us` from phone (strip non-digits); else `wa_lid` (stored with its `@lid` suffix); else throw.
  - `phoneFromChatId(chatId: string): string | null` — digits for `@c.us`, null otherwise.
  - `renderNumberedMenu(p: InteractiveMessagePayload): { text: string; options: { id: string; title: string }[] }` — body text, blank line, `1. <title>` per button/row in order (list sections flattened in order), blank line, footer if any.
  - `matchNumberedReply(text: string, options: { id: string; title: string }[]): string | null` — trimmed `"n"` (1-based) or case-insensitive exact title → option id; else null.
  - `openwaSendText(db, a: { accountId; contact: {phone; wa_lid}; text; replyToExternalId?: string | null }): Promise<string>` — returns OpenWA messageId; idempotency key `crypto.randomUUID()`.
  - `openwaSendMedia(db, a: { accountId; contact; kind; url; caption?; filename? }): Promise<string>`
  - `openwaSendInteractive(db, a: { accountId; conversationId; contact; payload }): Promise<{ messageId: string; contentText: string }>` — sends `renderNumberedMenu` text; upserts `openwa_menu_prompts` row (`options`, `sent_at = now()`) for the conversation.
  - `openwaSendReaction(db, a: { accountId; contact; externalMessageId; emoji }): Promise<void>`
  - `openwaSendTyping(db, a: { accountId; contact }): Promise<void>` — best-effort, swallows errors.

- [ ] **Step 1: Failing tests**
  - chat-id: `phone '+62 811-000' → '62811000@c.us'`; `lid only → '123@lid'`; `neither throws`; `phoneFromChatId('62811@c.us') === '62811'`, `('123@lid') === null`.
  - menu: buttons `[{id:'a',title:'Sales'},{id:'b',title:'Support'}]` with body `'Hi'` → text `'Hi\n\n1. Sales\n2. Support'`; list with two sections flattens in order; `matchNumberedReply(' 2 ', opts) === 'b'`; `matchNumberedReply('support', opts) === 'b'`; `matchNumberedReply('3', opts) === null`; `matchNumberedReply('hello', opts) === null`.
  - send (client and db mocked): `openwaSendText uses the account session and contact chat id`; `send on a disconnected session throws not_connected` (status `'disconnected'` → `OpenwaNotConnectedError`); `openwaSendInteractive stores the menu prompt for the conversation`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS. Gate.
- [ ] **Step 5: Commit** `feat(openwa): channel lookup, chat ids, numbered menus, senders`

---

### Task 5: Branch every outbound seam on the channel

**Files:**
- Modify: `src/lib/whatsapp/send-message.ts` (Meta block between credential load ~263 and insert ~482)
- Modify: `src/lib/flows/meta-send.ts` (`engineSendText`, `engineSendMedia`, `engineSendInteractiveButtons`, `engineSendInteractiveList`)
- Modify: `src/lib/automations/meta-send.ts` (`sendViaMeta` for text/template; `engineSendInteractive` inherits flows)
- Modify: `src/lib/ai/auto-reply.ts` (`showTypingIndicator`)
- Modify: `src/app/api/whatsapp/react/route.ts`
- Test: `src/lib/whatsapp/send-message.openwa.test.ts`, `src/lib/flows/meta-send.openwa.test.ts`, `src/lib/automations/meta-send.openwa.test.ts`

**Interfaces:**
- Consumes: Task 4 functions.
- Rule at each seam: `const channel = await getAccountChannel(db, accountId)`; if `'openwa'`, skip Meta credential load/decrypt and phone-variant retry, call the OpenWA sender, then run the **same** persistence code with `message_id = <OpenWA messageId>`. Meta branch is untouched code.
- Templates on OpenWA (`messageType === 'template'` / `engineSendTemplate`): resolve the template row the same way (`resolveTemplateRow`, `templateContentText`), send the rendered body as text (spec 5.6). Interactive on OpenWA: `openwaSendInteractive`; persist `content_text` = the menu text.
- `SendMessageError` for `OpenwaNotConnectedError`: code `'not_connected'`, HTTP 409, message "WhatsApp number is not connected".

- [ ] **Step 1: Failing tests** (Supabase and OpenWA client mocked, same mocking style as `send-message.test.ts`):
  - `openwa text send persists row with OpenWA message id` — insert called with `message_id: 'owa-1'`, Meta `sendTextMessage` never called.
  - `openwa template send goes out as rendered text`.
  - `openwa interactive send stores menu prompt and menu text`.
  - `openwa not connected maps to SendMessageError not_connected 409`.
  - flows: `engineSendInteractiveButtons on openwa sends numbered menu`; automations: `engineSendText on openwa does not decrypt meta credentials`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement the branches.**
- [ ] **Step 4: Run all tests** (`npm test`) → new tests PASS and every pre-existing test PASS unchanged. Gate.
- [ ] **Step 5: Commit** `feat(openwa): route outbound sends through OpenWA for openwa accounts`

---

### Task 6: Extract the inbound pipeline

**Files:**
- Create: `src/lib/inbound/types.ts`, `src/lib/inbound/process-inbound.ts`
- Modify: `src/app/api/whatsapp/webhook/route.ts` (`processMessage`, `findOrCreateContact`, `findOrCreateConversation`, `findContactByWaUserId`, `contactIdentityPatch`, `flagBroadcastReplyIfAny`, `lookupInternalIdByMetaId` move to lib; `parseMessageContent` and Meta signature/GET verify stay)
- Test: existing `src/app/api/whatsapp/webhook/route.test.ts` (must pass unchanged); `src/lib/inbound/process-inbound.test.ts`

**Interfaces:**
- Produces:
  - `type ParsedContent = { contentText: string | null; mediaUrl: string | null; mediaType: string | null; interactiveReplyId: string | null; errorCode: number | null; errorTitle: string | null; errorDetails: string | null; /* plus any further fields parseMessageContent returns today, unchanged */ }`
  - `interface InboundMessage { identity: WaIdentity & { lid?: string | null }; profileName: string | null; externalId: string; timestamp: string | null; messageType: string; content: ParsedContent; replyToExternalId: string | null }`
  - `processInbound(msg: InboundMessage, ctx: { accountId: string; configOwnerUserId: string }): Promise<{ conversationId: string; contactId: string; messageRowId: string | null } | null>` — contact + conversation find-or-create, insert, broadcast-reply flag, `conversation.created`, flows, automations, AI auto-reply, `message.received` outgoing webhook — the exact order and conditions `processMessage` has today.
  - `findOrCreateContact` gains lid matching: when `identity.lid` is set and no phone/BSUID match, match or create on `(account_id, wa_lid)`; when a later message carries both phone and lid for a lid-only contact, fill `phone` on that contact.
- `processMessage` in the route becomes: resolve identity → `parseMessageContent` → build `InboundMessage` → `processInbound`. Reactions stay Meta-side via `handleReaction`, but its DB part moves to `applyReaction(accountId: string, targetExternalId: string, emoji: string, contactId: string): Promise<void>` in `process-inbound.ts` so Task 7 reuses it.

- [ ] **Step 1: Run** `npx vitest run src/app/api/whatsapp/webhook` → PASS (baseline).
- [ ] **Step 2: Write failing tests** in `process-inbound.test.ts`: `lid-only sender creates contact with wa_lid`; `later message with phone fills phone on the lid contact`; `same externalId twice inserts one message row` (second insert hits the unique index and is treated as duplicate, not error).
- [ ] **Step 3: Move code; keep behaviour.**
- [ ] **Step 4: Run** the webhook route tests (unchanged) and new tests → PASS. Gate.
- [ ] **Step 5: Commit** `refactor(inbound): extract channel-agnostic inbound pipeline`

---

### Task 7: OpenWA webhook route

**Files:**
- Create: `src/lib/openwa/normalize.ts`, `src/lib/openwa/events.ts`, `src/app/api/openwa/webhook/route.ts`
- Test: `src/lib/openwa/normalize.test.ts`, `src/app/api/openwa/webhook/route.test.ts`

**Interfaces:**
- Consumes: `verifyOpenwaSignature`, `OpenwaClient.getMessageMedia`, `mirrorInboundMedia` (`src/lib/whatsapp/mirror-inbound-media.ts`), `processInbound`, `applyReaction`, `matchNumberedReply`, `phoneFromChatId`, `decrypt`.
- Produces:
  - `normalizeOpenwaMessage(data: OpenwaMessagePayload): { kind: 'skip'; reason: string } | { kind: 'message'; msg: Omit<InboundMessage, 'content'>; media: { inline?: { mimetype: string; data: string; filename?: string }; omitted?: boolean } | null; body: string; chatId: string }` — skip when `isGroup`, `kind !== 'individual'`, or `fromMe`; identity: phone from `senderPhone` or `phoneFromChatId(from)`, `lid` when `from` ends `@lid`; `replyToExternalId` from `quotedMessage.id`; `timestamp` from epoch seconds → ISO.
  - Route `POST /api/openwa/webhook`: read capped raw body (reuse the Meta route's `readCappedBody` pattern), parse envelope `{ event, sessionId, idempotencyKey, deliveryId, data }`, load config by `openwa_session_id = sessionId` (service role), load + decrypt secret from `openwa_session_secrets`, verify signature → 401 on failure, 404-equivalent 200 `{ status: 'ignored' }` for unknown session, then `after()` dispatch by event, return 200.
  - `events.ts`: `handleOpenwaMessage(cfg, data)`, `handleOpenwaAck(cfg, data)` (map `status` `sent|delivered|read|failed` onto the same `messages.status` update the Meta `handleStatusUpdate` does, keyed by `message_id = data.messageId`), `handleOpenwaReaction(cfg, data)` (find message by `message_id` in account → `applyReaction`), `handleOpenwaRevoked(cfg, data)` (mark the message deleted the way Meta deletions are shown; if wacrm has no such state, store `content_text = null` and set existing deleted flag — implementer: follow `src/lib/whatsapp` revoke handling if present, else skip and log), `handleOpenwaSession(cfg, event, data)` (`session.status` → `openwa_status`; `session.authenticated` → `openwa_phone` + status `ready`; `session.disconnected` → `disconnected`; `session.restriction` `active:true` → `restricted`, `active:false` → leave status to the next `session.status`).
  - Content building for OpenWA: text → `contentText = body`; media inline → `mirrorInboundMedia` with the decoded bytes; `omitted: true` → `getMessageMedia` then mirror; numbered reply: if `openwa_menu_prompts` row exists for the resolved conversation with `sent_at` within 24 h and `matchNumberedReply(body, options)` returns an id → `interactiveReplyId = id`, `messageType = 'interactive'`, delete the prompt row. (The conversation is resolved before content: look up the contact/conversation first, or let `processInbound` accept a `resolveContent(conversationId)` callback — implementer's choice, tested below.)

- [ ] **Step 1: Failing tests**
  - normalize: `group message is skipped`; `fromMe is skipped`; `@lid sender with senderPhone yields phone and lid`; `@lid sender without senderPhone yields lid only`; `quoted message sets replyToExternalId`; `epoch seconds become ISO timestamp`.
  - route (build a real `Request` with a signed raw body and call the exported `POST`, so the signature, parsing and dispatch cross the real boundary — no handler-only unit tests):
    - `invalid signature returns 401`
    - `unknown session returns 200 ignored`
    - `message.received text creates message via processInbound`
    - `redelivered message.received stores one row`
    - `omitted media is fetched and mirrored`
    - `reply "2" with an open menu advances as interactive reply`
    - `plain digit without an open menu stays text`
    - `message.ack read updates message status`
    - `session.authenticated stores phone and marks ready`
    - `session.disconnected marks config disconnected`
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** The route sets `export const maxDuration` like the Meta route.
- [ ] **Step 4: Run** → PASS. Gate.
- [ ] **Step 5: Commit** `feat(openwa): inbound webhook`

---

### Task 8: Replies typed on the phone (`message.sent` echoes)

**Files:**
- Modify: `src/lib/openwa/events.ts`, `src/app/api/openwa/webhook/route.ts`
- Test: `src/lib/openwa/echo.test.ts`

**Interfaces:**
- Produces: `handleOpenwaEcho(cfg, data, opts?: { graceMs?: number; sleep?: (ms: number) => Promise<void> }): Promise<'skipped_own_send' | 'recorded_phone_reply' | 'ignored'>`
  - Ignore groups/non-individual as in Task 7.
  - Wait `graceMs` (default `10_000`), then look up `messages` by `message_id = data.id` within the account. Found → `'skipped_own_send'`.
  - Not found → resolve contact/conversation from `data.to`, insert an outbound row (`direction`/`sender` columns as wacrm marks agent messages, `sender_id = null`, `message_id = data.id`) using insert-or-ignore on the unique index; set `conversations.ai_autoreply_disabled = true`; set active `flow_runs` for that contact in the account to `status = 'paused_by_agent'` (an existing allowed status, migration 052); return `'recorded_phone_reply'`.
- Resume: the existing AI toggle (`src/app/api/ai/autoreply/[conversationId]/route.ts`, `ai-thread-banner.tsx`) is how an agent resumes; no new UI.

- [ ] **Step 1: Failing tests** (fake `sleep`):
  - `echo of wacrm's own send is skipped` — row with that message_id exists before the call.
  - `echo for an id stored during the grace window is skipped` — the row is inserted by the fake `sleep` callback (simulates the send finishing after the echo arrived); result `'skipped_own_send'`, no second insert, AI not paused.
  - `phone-typed reply is recorded and pauses AI and flows` — asserts insert, `ai_autoreply_disabled: true`, flow_runs update to `'paused_by_agent'`.
  - `group echo is ignored`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement**; route dispatches `message.sent` to it inside `after()`. **Step 4: Run** → PASS. Gate.
- [ ] **Step 5: Commit** `feat(openwa): record replies sent from the phone and pause automation`

---

### Task 9: Connect / disconnect API and Settings UI

**Files:**
- Create: `src/app/api/openwa/connect/route.ts`, `src/app/api/openwa/qr/route.ts`, `src/app/api/openwa/pairing-code/route.ts`, `src/app/api/openwa/disconnect/route.ts`, `src/components/settings/openwa-connect.tsx`
- Modify: `src/components/settings/whatsapp-config.tsx` (channel picker), `src/components/settings/settings-overview.tsx` (status line), `messages/en.json` (+ `ko`, `pt`, `es` keys with English fallback text where untranslated, following repo convention)
- Test: `src/app/api/openwa/connect/route.test.ts`, `src/app/api/openwa/disconnect/route.test.ts`

**Interfaces:**
- All routes: authenticated user, `is_account_member(account_id, 'admin')` equivalent check as `src/app/api/whatsapp/config/route.ts` does; service role for writes to secrets.
- `POST /api/openwa/connect` body `{ acceptRisk: true }` → 400 unless `acceptRisk === true`; 409 if account has a Meta config with conversations, or any conversations when switching channel (spec 5.2). Creates session `wacrm-<accountId>`, generates a 32-byte hex secret, `createWebhook` with url `${APP_URL}/api/openwa/webhook` and events `message.received, message.sent, message.ack, message.failed, message.reaction, message.revoked, session.status, session.qr, session.authenticated, session.disconnected, session.restriction`, stores config row (`channel 'openwa'`, ids, status `'created'`) and encrypted secret, `startSession`. Idempotent: an existing openwa row for the account is reused (no second session). Returns `{ status }`.
- `GET /api/openwa/qr` → `{ status, qr }` from `getQr`, also refreshes `openwa_status`.
- `POST /api/openwa/pairing-code` body `{ phone }` → `{ code }`.
- `POST /api/openwa/disconnect` → `logout`, `deleteWebhook`, `deleteSession`, delete secret, set config `openwa_status 'disconnected'`, `openwa_session_id = null` (row kept so the account stays on the OpenWA channel).
- UI: picker "Connect with QR (OpenWA)" vs "Meta Cloud API"; OpenWA path shows the ban-risk notice (dedicated number, warm-up, no cold blasts — wording from OpenWA README §"Before you connect a number") with a required checkbox; then QR image (poll `GET /api/openwa/qr` every 3 s until `ready`), "Use pairing code instead", connected number + status badge, Disconnect button with confirm.
- Inbox banner (reuse the existing connection-health banner location in the inbox, if any, else top of `message-thread.tsx`): when `channel === 'openwa'` and `openwa_status !== 'ready'`, show "WhatsApp number not connected — reconnect in Settings" (spec 5.4).
- Templates on OpenWA (spec 5.6): the templates page still creates and edits templates, but saves them locally with the approved status and never calls Meta submit/sync/edit/delete; header media and buttons are hidden (body + variables only).
- Hide for `channel === 'openwa'`: Meta template submit/sync, phone health, registration UI, and the 24 h window lock in `src/components/inbox/message-composer.tsx` and `message-thread.tsx`, and the window filters in `src/lib/inbox/inbox-filters.ts`. The composer reads the channel from the existing config fetch it already makes (add `channel` to that select).

- [ ] **Step 1: Failing tests:** `template create on openwa saves locally as approved without calling Meta`; `connect without acceptRisk is 400`; `connect creates session, webhook with the eleven events, encrypted secret, starts session`; `second connect reuses the existing session`; `connect refused when account has conversations on another channel`; `non-admin member gets 403`; `disconnect logs out and deletes session and webhook`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement routes and UI.** **Step 4: Run** → PASS. Gate.
- [ ] **Step 5: Manual check:** `npm run dev` with a local OpenWA (Task 11 compose), open Settings → WhatsApp, connect a test number by QR, see status `ready` and the number. Composer shows no 24 h lock on that account.
- [ ] **Step 6: Commit** `feat(openwa): connect by QR in settings; hide Meta-only features`

---

### Task 10: Paced broadcasts on OpenWA

**Files:**
- Modify: `src/lib/whatsapp/broadcast-core.ts` (`deliverBroadcast`), `src/lib/whatsapp/broadcast-resume.ts`, `src/app/api/whatsapp/broadcast/[id]/resume/route.ts`, `src/app/api/v1/broadcasts/route.ts`, `src/app/api/whatsapp/broadcast/route.ts`, `src/hooks/use-broadcast-sending.ts`, the broadcast compose UI (template picker → message text for OpenWA)
- Create: `src/lib/openwa/broadcast.ts`
- Test: `src/lib/openwa/broadcast.test.ts`

**Interfaces:**
- Produces: `deliverOpenwaBroadcast(db, a: { accountId: string; broadcastId: string }): Promise<{ submitted: number; deferred: number }>` — loads pending recipients, renders each recipient's text (template body with per-recipient variables, same substitution as Meta broadcasts), sends in `sendBulk` batches of ≤ 100 with `delayBetweenMessages: 20000`, stores `batchId` per recipient, marks recipients refused by pacing (`429 SEND_PACING_LIMITED`) as `deferred`. Per-recipient delivery status arrives via `message.ack` / `message.failed` (Task 7) keyed by the message id OpenWA reports for each item.
- `deliverBroadcast` and every resume/API path: if channel is `'openwa'`, call `deliverOpenwaBroadcast` and never decrypt Meta credentials; the browser-tab sending loop in `use-broadcast-sending.ts` is not used for OpenWA accounts (server submits once).
- Deferred recipients: the existing automations/flows cron route (`src/app/api/automations/cron/route.ts`) gains a step that re-submits `deferred` recipients of OpenWA broadcasts once per day.
- Compose UI on OpenWA: warning "Send only to people who expect to hear from you"; no Meta template required.
- Recipient status column: if `broadcast_recipients.status` has a CHECK, add `'deferred'` in a new migration `062_broadcast_deferred.sql`.

- [ ] **Step 1: Failing tests:** `250 recipients go out as three bulk batches with 20s delay`; `pacing-limited recipients are marked deferred`; `deliverBroadcast on openwa never decrypts meta credentials`; `cron resubmits deferred recipients`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS. Gate.
- [ ] **Step 5: Commit** `feat(openwa): paced plain-text broadcasts`

---

### Task 11: Run it together, and end-to-end check

**Files:**
- Create: `docker-compose.openwa.yml`, `docs/openwa.md`
- Modify: `.env.local.example` (add `OPENWA_BASE_URL`, `OPENWA_API_KEY`, `APP_URL` if not present)

**Interfaces:**
- `docker-compose.openwa.yml`: services `wacrm` (existing Dockerfile) and `openwa` (image from OpenWA's compose, data volume, env `RESOLVE_LID_TO_PHONE=true`, `SEND_PACING_ENABLED=true`, engine `whatsapp-web.js`); wacrm reaches OpenWA at `http://openwa:2785`; OpenWA reaches wacrm's webhook at `http://wacrm:3000/api/openwa/webhook` (OpenWA's webhook SSRF guard: allow that host per OpenWA docs if it blocks private addresses).
- `docs/openwa.md`: setup steps, reading OpenWA's admin key (`docker exec openwa-api cat /app/data/.api-key`), ban-risk guidance, backup note (OpenWA `data` volume holds session auth).

- [ ] **Step 1: Run** `docker compose -f docker-compose.openwa.yml build && docker compose -f docker-compose.openwa.yml up -d`. Expected: both containers healthy.
- [ ] **Step 2: Full gate** `npm run lint && npm run typecheck && npm test && npm run build`. Expected: pass.
- [ ] **Step 3: Manual end-to-end on a dedicated test number** (spec §6): create two accounts with two logins (Hosting, Charge Store; spec goal 5) and confirm neither sees the other's inbox; connect by QR; customer message arrives in inbox with contact; knowledge-base answer from AI auto-reply; ask for a human → handoff; flow with buttons shows numbered menu and "2" advances it; image over 1 MiB arrives and displays; ticks go sent → delivered → read; reply typed on the phone appears in the CRM and pauses AI; small broadcast to 3 opted-in numbers goes out ~20 s apart; disconnect from Settings. Record each as pass/fail in the PR description.
- [ ] **Step 4: Commit** `chore(openwa): compose file and setup docs`, push branch, open PR to the fork's `main`.
