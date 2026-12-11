-- ============================================================
-- 068_ai_voice_transcription.sql — transcribe inbound voice notes
--
-- The auto-reply bot only reads text, so a voice note used to get a
-- fixed "please type your question" reply. With this migration an
-- inbound audio message can be transcribed with the account's own AI
-- key (Gemini or OpenAI); the transcript is shown in the inbox and fed
-- to the bot as the customer's message.
--
--   1. messages.transcript / transcript_status — the text and where the
--      transcription stands. Both NULL on every existing row and on every
--      non-audio message.
--   2. ai_configs.transcribe_voice_notes — the Setup toggle, on by
--      default (it only takes effect for providers that accept audio).
--   3. ai_usage_log.mode gains 'transcription' so its tokens show as a
--      separate bucket on the Usage tab.
--
-- Additive and idempotent: safe to run on existing data and to re-run.
-- ============================================================

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS transcript text;

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS transcript_status text;

ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_transcript_status_check;

ALTER TABLE messages
  ADD CONSTRAINT messages_transcript_status_check
  CHECK (
    transcript_status IS NULL
    OR transcript_status IN ('pending', 'done', 'failed', 'skipped', 'unsupported')
  );

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS transcribe_voice_notes boolean NOT NULL DEFAULT true;

-- 033 declared the mode CHECK inline, so Postgres named it
-- ai_usage_log_mode_check.
ALTER TABLE ai_usage_log
  DROP CONSTRAINT IF EXISTS ai_usage_log_mode_check;

ALTER TABLE ai_usage_log
  ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply', 'draft', 'transcription'));
