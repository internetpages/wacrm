-- ============================================================
-- Paced broadcasts over OpenWA: recipient batch columns + 'deferred'
-- ============================================================
-- An OpenWA account's broadcast is handed to OpenWA's bulk send
-- (`POST .../messages/send-bulk`, OpenWA docs/06-api-specification.md
-- §6.4.2). The submit answers 202 with no per-item message ids, so the
-- recipient row has to remember what it was sent and in which batch:
--
-- 1. openwa_batch_id / openwa_chunk / openwa_attempt: the client batch
--    id the recipient went out in (`wacrm-<broadcastId>-<chunk>-<attempt>`),
--    written BEFORE the submit so a retried submit reuses it (OpenWA
--    refuses a duplicate batch id with 400) and can never send twice.
--    openwa_chunk only grows per broadcast (a new chunk takes max + 1),
--    which is what keeps every batch id of a broadcast unique.
--    OpenWA runs each batch in its own loop at once, so wacrm keeps at most
--    one batch open per account (src/lib/openwa/broadcast.ts).
-- 2. openwa_chat_id / openwa_text: the chat and rendered text, so the
--    item's `message.sent` echo (§6.6) is recognised as wacrm's own
--    send rather than recorded as a reply typed on the phone.
-- 3. openwa_submitted_at: set once OpenWA accepted the batch; NULL
--    while a written-ahead batch is unconfirmed.
-- 4. openwa_deferred_at: when OpenWA's daily pacing cap refused the
--    item (`SEND_PACING_LIMITED` in the batch results). The cron
--    resubmits it a day later.
-- 5. status gains 'deferred' (the pacing refusal above). It counts
--    toward none of the broadcast counters (_bcast_cols_for_status,
--    005, falls through to the empty set).
--
-- All columns are NULL on Meta recipients. Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE broadcast_recipients
  ADD COLUMN IF NOT EXISTS openwa_batch_id TEXT,
  ADD COLUMN IF NOT EXISTS openwa_chunk INTEGER,
  ADD COLUMN IF NOT EXISTS openwa_attempt INTEGER,
  ADD COLUMN IF NOT EXISTS openwa_chat_id TEXT,
  ADD COLUMN IF NOT EXISTS openwa_text TEXT,
  ADD COLUMN IF NOT EXISTS openwa_submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS openwa_deferred_at TIMESTAMPTZ;

COMMENT ON COLUMN broadcast_recipients.openwa_batch_id IS
  'OpenWA send-bulk client batch id this recipient went out in. NULL '
  'for Meta recipients and OpenWA recipients not yet submitted.';
COMMENT ON COLUMN broadcast_recipients.openwa_chunk IS
  'Chunk number in openwa_batch_id; grows per broadcast, never reused.';
COMMENT ON COLUMN broadcast_recipients.openwa_attempt IS
  'How many times this recipient has been submitted (attempt in openwa_batch_id).';
COMMENT ON COLUMN broadcast_recipients.openwa_chat_id IS
  'OpenWA chat id the recipient was sent to (matches message.sent data.to).';
COMMENT ON COLUMN broadcast_recipients.openwa_text IS
  'Rendered text sent to the recipient (matches message.sent data.body).';
COMMENT ON COLUMN broadcast_recipients.openwa_submitted_at IS
  'When OpenWA accepted the batch. NULL while the submit is unconfirmed.';
COMMENT ON COLUMN broadcast_recipients.openwa_deferred_at IS
  'When OpenWA''s pacing cap deferred the recipient (status deferred).';

-- 'deferred' joins the recipient status CHECK (001, inline, so named
-- broadcast_recipients_status_check).
ALTER TABLE broadcast_recipients
  DROP CONSTRAINT IF EXISTS broadcast_recipients_status_check;
ALTER TABLE broadcast_recipients
  ADD CONSTRAINT broadcast_recipients_status_check
  CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'replied', 'failed', 'deferred'));

-- The cron reads open batches (pending rows with a batch id) and due
-- deferred rows across all accounts.
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_openwa_open
  ON broadcast_recipients (openwa_batch_id)
  WHERE openwa_batch_id IS NOT NULL AND status = 'pending';
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_openwa_deferred
  ON broadcast_recipients (openwa_deferred_at)
  WHERE status = 'deferred';

-- Echo matching: a submitted recipient with no message id yet, by chat.
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_openwa_echo
  ON broadcast_recipients (openwa_chat_id)
  WHERE openwa_batch_id IS NOT NULL AND whatsapp_message_id IS NULL;
