-- ============================================================
-- 066_whatsapp_config_channel_guard.sql — the channel and OpenWA
-- gateway columns of whatsapp_config are server-only
-- ============================================================
-- The problem
--
--   whatsapp_config's update policy (017, whatsapp_config_update) lets
--   any account admin update the account's row, and 063 grants
--   authenticated UPDATE on the whole table. RLS limits WHICH ROW, not
--   WHICH COLUMNS, so an admin could PATCH through PostgREST with the
--   anon key:
--
--     PATCH /rest/v1/whatsapp_config?account_id=eq.<own>
--       { "openwa_session_id": "<another account's session>" }
--
--   The server then drives that session with the global OpenWA admin
--   key (send, logout, delete), and the webhook route maps the other
--   account's events to this row. `channel`, `openwa_webhook_id`,
--   `openwa_status` and `openwa_phone` are the same kind of state:
--   written by the connect / disconnect / qr routes and the webhook
--   from what the gateway says, never typed by a user.
--
-- The fix
--
--   A BEFORE INSERT OR UPDATE trigger, the 034 pattern (profiles
--   privilege columns): when the caller is a browser role (`current_user`
--   is `authenticated` or `anon`, as PostgREST sets it from the JWT),
--     - an UPDATE may not change channel or any openwa_* column;
--     - an INSERT may only create a Meta row: channel 'meta' and every
--       openwa_* column NULL.
--   The server writes those columns with the service-role key
--   (`current_user` = service_role) and SECURITY DEFINER code runs as
--   postgres, so both pass. Every other column (Meta credentials saved
--   from Settings, mirror_inbound_media, ...) is untouched by the guard.
--
--   A trigger rather than a column-level REVOKE: 063 re-grants
--   table-wide UPDATE to authenticated, and a later blanket GRANT would
--   silently undo a column REVOKE; a trigger does not depend on grants.
--
-- Idempotent — safe to re-run.
-- ============================================================

CREATE OR REPLACE FUNCTION public.enforce_whatsapp_config_channel_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.channel IS DISTINCT FROM 'meta'
       OR NEW.openwa_session_id IS NOT NULL
       OR NEW.openwa_webhook_id IS NOT NULL
       OR NEW.openwa_status IS NOT NULL
       OR NEW.openwa_phone IS NOT NULL
    THEN
      RAISE EXCEPTION
        'whatsapp_config channel and openwa_* columns are set by the server only'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.channel IS DISTINCT FROM OLD.channel
     OR NEW.openwa_session_id IS DISTINCT FROM OLD.openwa_session_id
     OR NEW.openwa_webhook_id IS DISTINCT FROM OLD.openwa_webhook_id
     OR NEW.openwa_status IS DISTINCT FROM OLD.openwa_status
     OR NEW.openwa_phone IS DISTINCT FROM OLD.openwa_phone
  THEN
    RAISE EXCEPTION
      'whatsapp_config channel and openwa_* columns are set by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_whatsapp_config_channel_columns() OWNER TO postgres;

DROP TRIGGER IF EXISTS enforce_whatsapp_config_channel_columns ON public.whatsapp_config;
CREATE TRIGGER enforce_whatsapp_config_channel_columns
  BEFORE INSERT OR UPDATE ON public.whatsapp_config
  FOR EACH ROW EXECUTE FUNCTION public.enforce_whatsapp_config_channel_columns();

-- ============================================================
-- Manual validation (psql as postgres against a local stack):
--
--   BEGIN;
--   SET LOCAL ROLE authenticated;
--   UPDATE whatsapp_config SET openwa_session_id = 'x';   -- 42501
--   ROLLBACK;
--
--   Through PostgREST with an admin's JWT:
--     PATCH /rest/v1/whatsapp_config?account_id=eq.<own> {"channel":"openwa"}  -> 403 / 42501
--     PATCH /rest/v1/whatsapp_config?account_id=eq.<own> {"mirror_inbound_media":false} -> 204
-- ============================================================
