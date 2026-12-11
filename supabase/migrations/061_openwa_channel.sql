-- ============================================================
-- OpenWA channel: a second per-account WhatsApp transport
-- ============================================================
-- An account can now connect WhatsApp through OpenWA (an unofficial
-- gateway driving a WhatsApp Web session) instead of the Meta Cloud
-- API. It is still ONE number per account, so the existing
-- UNIQUE(account_id) on whatsapp_config (017) stays: the row simply
-- says which transport it uses.
--
-- 1. whatsapp_config gains `channel` plus the OpenWA session columns.
--    Existing rows are Meta rows and keep that via the column default.
-- 2. phone_number_id / access_token become nullable, because an OpenWA
--    row has neither. A CHECK keeps the Meta guarantee: a 'meta' row
--    must still carry both, exactly as the NOT NULLs enforced before.
-- 3. openwa_session_secrets holds the per-session webhook secret in its
--    own table so it is never reachable through whatsapp_config's
--    member-readable SELECT policy (017). RLS on, no policies: only the
--    service role (webhook route, server actions) can read it.
-- 4. contacts.wa_lid stores WhatsApp's LID identifier, which OpenWA
--    can report instead of a phone number. Same shape as wa_user_id
--    (040): a partial unique index so one LID is one contact.
-- 5. openwa_menu_prompts remembers the numbered-menu prompt last sent
--    in a conversation, so a numeric reply can be mapped back to the
--    option (OpenWA has no interactive buttons). Service role only.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- ---- 1. whatsapp_config: channel + OpenWA session columns ----

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'meta'
    CHECK (channel IN ('meta', 'openwa')),
  ADD COLUMN IF NOT EXISTS openwa_session_id TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS openwa_webhook_id TEXT,
  ADD COLUMN IF NOT EXISTS openwa_status TEXT
    CHECK (openwa_status IN (
      'created', 'initializing', 'qr_ready', 'authenticating', 'ready',
      'action_required', 'disconnected', 'failed', 'restricted'
    )),
  ADD COLUMN IF NOT EXISTS openwa_phone TEXT;

COMMENT ON COLUMN whatsapp_config.channel IS
  'Which transport this account''s WhatsApp number uses: ''meta'' (Cloud '
  'API, the default) or ''openwa'' (unofficial gateway). One row per '
  'account either way (whatsapp_config_account_id_key).';
COMMENT ON COLUMN whatsapp_config.openwa_session_id IS
  'OpenWA session identifier. Unique across accounts so an inbound '
  'webhook maps to exactly one config row. NULL for Meta rows.';
COMMENT ON COLUMN whatsapp_config.openwa_webhook_id IS
  'Id of the webhook registered on the OpenWA session, kept so it can '
  'be replaced or removed. NULL for Meta rows.';
COMMENT ON COLUMN whatsapp_config.openwa_status IS
  'Last known OpenWA session state. NULL for Meta rows.';
COMMENT ON COLUMN whatsapp_config.openwa_phone IS
  'Phone number the linked WhatsApp account reports, once paired. NULL '
  'for Meta rows or before pairing.';

-- ---- 2. Meta credentials are only mandatory for Meta rows ----

ALTER TABLE whatsapp_config ALTER COLUMN phone_number_id DROP NOT NULL;
ALTER TABLE whatsapp_config ALTER COLUMN access_token DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_config_meta_credentials_check'
      AND conrelid = 'whatsapp_config'::regclass
  ) THEN
    ALTER TABLE whatsapp_config
      ADD CONSTRAINT whatsapp_config_meta_credentials_check
      CHECK (channel <> 'meta' OR (phone_number_id IS NOT NULL AND access_token IS NOT NULL));
  END IF;
END
$$;

-- ---- 3. Per-session webhook secret (service role only) ----

CREATE TABLE IF NOT EXISTS openwa_session_secrets (
  config_id UUID PRIMARY KEY REFERENCES whatsapp_config(id) ON DELETE CASCADE,
  webhook_secret TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- RLS on with no policies = no access for anon/authenticated; the
-- service role bypasses RLS. Deliberate: members can read
-- whatsapp_config, and must not be able to read this.
ALTER TABLE openwa_session_secrets ENABLE ROW LEVEL SECURITY;

-- ---- 4. contacts.wa_lid ----

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS wa_lid TEXT;

COMMENT ON COLUMN contacts.wa_lid IS
  'WhatsApp LID (linked identifier) reported by OpenWA when it does not '
  'expose a phone number. NULL for contacts reached any other way.';

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_account_wa_lid
  ON contacts (account_id, wa_lid)
  WHERE wa_lid IS NOT NULL;

-- ---- 5. Numbered-menu prompts (service role only) ----

CREATE TABLE IF NOT EXISTS openwa_menu_prompts (
  conversation_id UUID PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  options JSONB NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE openwa_menu_prompts ENABLE ROW LEVEL SECURITY;
