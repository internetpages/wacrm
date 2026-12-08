-- Post-migration assertions for the CI job in
-- `.github/workflows/migrations.yml`.
--
-- `supabase db reset` already fails on any statement Postgres rejects,
-- so this is not about syntax. It's about the quieter failure: a
-- migration that applies cleanly and does nothing. Every DDL statement
-- in this repo is guarded with IF NOT EXISTS / ON CONFLICT so the files
-- can be re-run safely, and that same guard turns a typo'd object name
-- into a silent no-op with a green checkmark.
--
-- Keep this thin. It is a smoke test for "did the migrations actually
-- build the schema", not a spec of it — asserting every column here
-- would just be the migrations restated in a second place, drifting.
DO $$
DECLARE
  guard_outcome TEXT;
BEGIN
  -- The core tables, from 001.
  IF to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'public.messages is missing — migrations did not apply';
  END IF;
  IF to_regclass('public.whatsapp_config') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_config is missing — migrations did not apply';
  END IF;

  -- Supabase provides the storage schema; migrations 016/020/023 write
  -- to it. If it is absent the bucket migrations silently accomplish
  -- nothing, which is precisely the case a plain "no errors" run hides.
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION
      'storage.buckets is missing — the storage schema was not available when the bucket migrations ran';
  END IF;

  -- Buckets are UPSERTed, so their absence means the INSERT never ran.
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION 'the chat-media bucket row was not created (migration 023)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'flow-media') THEN
    RAISE EXCEPTION 'the flow-media bucket row was not created (migration 016)';
  END IF;

  -- Account scoping (017) is load-bearing for every RLS policy.
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION 'public.accounts is missing — migration 017 did not apply';
  END IF;

  -- The BSUID index (040) is the only thing stopping a username-only
  -- WhatsApp sender from forking a new contact per inbound message. A
  -- typo in its name would apply cleanly and guarantee nothing.
  IF to_regclass('public.idx_contacts_account_wa_user_id') IS NULL THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_user_id is missing — migration 040 did not apply';
  END IF;

  -- 041 repairs create_broadcast_with_recipients, which 037/038 shipped
  -- with an ambiguous bare `RETURNING id, contact_id` (SQLSTATE 42702 on
  -- first call — plpgsql resolves names at execution, not CREATE, so a
  -- plain replay can't catch it). Assert the qualified form is what's
  -- actually installed.
  IF pg_get_functiondef(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb)'::regprocedure
     ) NOT LIKE '%RETURNING id, broadcast_recipients.contact_id%' THEN
    RAISE EXCEPTION
      'create_broadcast_with_recipients still has the ambiguous RETURNING — migration 041 did not apply';
  END IF;

  IF to_regprocedure(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb[])'
     ) IS NOT NULL THEN
    RAISE EXCEPTION
      'the JSONB[] overload of create_broadcast_with_recipients still exists — migration 049 did not apply';
  END IF;

  -- The failure-reason columns (042) are only ever written by the
  -- status webhook, which uses an untyped update — a missing column
  -- there is a runtime PostgREST error on every failed send, not a
  -- compile error.
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name IN ('error_code', 'error_title', 'error_details')
  ) <> 3 THEN
    RAISE EXCEPTION
      'messages.error_code/error_title/error_details are missing — migration 042 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND cmd IN ('SELECT', 'ALL')
      AND (roles && ARRAY['public', 'anon']::name[])
      AND (qual LIKE '%avatars%' OR qual LIKE '%flow-media%' OR qual LIKE '%chat-media%')
  ) THEN
    RAISE EXCEPTION
      'a storage SELECT policy on avatars/flow-media/chat-media still applies to anon — migration 043 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
      AND policyname IN (
        'Users can read their own avatar',
        'Members can read flow media',
        'Members can read chat media'
      )
  ) <> 3 THEN
    RAISE EXCEPTION
      'the scoped storage SELECT policies are missing — migration 043 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public._bcast_bump(uuid,text,integer)',
      'public.recompute_broadcast_counts(uuid)',
      'public.claim_ai_reply_slot(uuid,integer)',
      'public.record_webhook_failure(uuid,integer)',
      'public.merge_duplicate_contacts()',
      'public.merge_duplicate_conversations()'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
       OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION
      'an internal SECURITY DEFINER function is still executable by anon/authenticated — migration 044 did not apply';
  END IF;

  -- 045 widens the automation_pending_executions status CHECK. It is a
  -- DROP + ADD by name, so a wrong constraint name would leave the old
  -- CHECK in place and every "wait for reply" park would be rejected at
  -- runtime, not at migration time.
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'automation_pending_executions_status_check')
     ) NOT LIKE '%awaiting_reply%' THEN
    RAISE EXCEPTION
      'automation_pending_executions_status_check does not allow awaiting_reply — migration 045 did not apply';
  END IF;
  IF to_regclass('public.idx_automation_pending_awaiting_reply') IS NULL THEN
    RAISE EXCEPTION
      'idx_automation_pending_awaiting_reply is missing — migration 045 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND column_default LIKE '%uuid_generate_v%'
  ) THEN
    RAISE EXCEPTION
      'a public column default still calls uuid-ossp; use gen_random_uuid() so a fresh hosted db push does not hit 42883';
  END IF;

  IF to_regprocedure('public.dashboard_overview(integer,text)') IS NULL THEN
    RAISE EXCEPTION 'public.dashboard_overview(integer, text) is missing — migration 059 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'messages_track_conversation_times') THEN
    RAISE EXCEPTION 'messages_track_conversation_times trigger is missing — migration 059 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'conversations_stamp_closed_at')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'deals_stamp_closed_at') THEN
    RAISE EXCEPTION 'closed_at triggers are missing — migration 059 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.dashboard_overview(integer,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute dashboard_overview — migration 059 grants are wrong';
  END IF;

  -- 061 (OpenWA channel). Every statement is guarded, so a typo'd name
  -- would apply as a silent no-op; the secrets tables must also stay
  -- closed to members (RLS on, no policies).
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
      AND column_name IN ('channel', 'openwa_session_id', 'openwa_webhook_id',
                          'openwa_status', 'openwa_phone')
  ) <> 5 THEN
    RAISE EXCEPTION 'whatsapp_config OpenWA columns are missing — migration 061 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_config_meta_credentials_check'
  ) THEN
    RAISE EXCEPTION 'whatsapp_config_meta_credentials_check is missing — migration 061 did not apply';
  END IF;
  IF to_regclass('public.idx_contacts_account_wa_lid') IS NULL THEN
    RAISE EXCEPTION 'idx_contacts_account_wa_lid is missing — migration 061 did not apply';
  END IF;
  IF to_regclass('public.openwa_session_secrets') IS NULL
     OR to_regclass('public.openwa_menu_prompts') IS NULL THEN
    RAISE EXCEPTION 'openwa_session_secrets / openwa_menu_prompts are missing — migration 061 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('openwa_session_secrets', 'openwa_menu_prompts')
  ) OR EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid IN ('public.openwa_session_secrets'::regclass, 'public.openwa_menu_prompts'::regclass)
      AND NOT relrowsecurity
  ) THEN
    RAISE EXCEPTION 'OpenWA service-only tables must have RLS enabled and no policies — migration 061';
  END IF;

  -- 062 (paced OpenWA broadcasts). The batch columns are guarded with
  -- IF NOT EXISTS, and the status CHECK is dropped and re-added, so a
  -- typo'd constraint name would leave 'deferred' rejected.
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'broadcast_recipients'
      AND column_name IN ('openwa_batch_id', 'openwa_chunk', 'openwa_attempt', 'openwa_chat_id',
                          'openwa_text', 'openwa_submitted_at', 'openwa_deferred_at')
  ) <> 7 THEN
    RAISE EXCEPTION 'broadcast_recipients OpenWA columns are missing — migration 062 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'broadcast_recipients_status_check'
      AND conrelid = 'public.broadcast_recipients'::regclass
      AND pg_get_constraintdef(oid) LIKE '%deferred%'
  ) THEN
    RAISE EXCEPTION 'broadcast_recipients_status_check does not allow deferred — migration 062 did not apply';
  END IF;
  IF to_regclass('public.idx_broadcast_recipients_openwa_open') IS NULL
     OR to_regclass('public.idx_broadcast_recipients_openwa_deferred') IS NULL
     OR to_regclass('public.idx_broadcast_recipients_openwa_echo') IS NULL THEN
    RAISE EXCEPTION 'broadcast_recipients OpenWA indexes are missing — migration 062 did not apply';
  END IF;
  IF to_regclass('public.openwa_send_slots') IS NULL
     OR to_regprocedure('public.claim_openwa_send_slot(uuid,text,timestamptz,timestamptz,timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'openwa_send_slots / claim_openwa_send_slot are missing — migration 062 did not apply';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'openwa_send_slots')
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.openwa_send_slots'::regclass) THEN
    RAISE EXCEPTION 'openwa_send_slots must have RLS enabled and no policies — migration 062';
  END IF;
  IF has_function_privilege('anon', 'public.claim_openwa_send_slot(uuid,text,timestamptz,timestamptz,timestamptz)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.claim_openwa_send_slot(uuid,text,timestamptz,timestamptz,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'claim_openwa_send_slot must be service-role only — migration 062';
  END IF;

  -- 063 (explicit Data API grants). Newer Supabase stacks no longer
  -- grant the API roles anything on new public tables, so without 063
  -- every migration applies and the app still cannot read a row.
  IF NOT has_table_privilege('authenticated', 'public.profiles', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.accounts', 'SELECT') THEN
    RAISE EXCEPTION 'API roles lack table grants — migration 063 did not apply';
  END IF;
  IF has_column_privilege('authenticated', 'public.notifications', 'title', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.pending_message_statuses', 'SELECT') THEN
    RAISE EXCEPTION 'the 027/054 table restrictions were lost — migration 063';
  END IF;

  -- 066 (channel / openwa_* columns are server-only). Existence, then the
  -- guard itself: as the browser role, inserting an OpenWA row must be
  -- refused by the trigger (its own message, before RLS), while a plain
  -- Meta row gets past the trigger and is stopped by RLS instead (no
  -- auth.uid() here). Both inserts fail, so nothing is written.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'enforce_whatsapp_config_channel_columns'
      AND tgrelid = 'public.whatsapp_config'::regclass
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'enforce_whatsapp_config_channel_columns trigger is missing — migration 066 did not apply';
  END IF;
  SET LOCAL ROLE authenticated;
  BEGIN
    INSERT INTO public.whatsapp_config (account_id, user_id, channel, openwa_session_id)
    VALUES (gen_random_uuid(), gen_random_uuid(), 'openwa', 'verify-schema-guard');
    guard_outcome := 'inserted';
  EXCEPTION WHEN OTHERS THEN
    guard_outcome := SQLERRM;
  END;
  IF guard_outcome NOT LIKE '%set by the server only%' THEN
    RESET ROLE;
    RAISE EXCEPTION 'authenticated could insert an OpenWA whatsapp_config row (%) — migration 066', guard_outcome;
  END IF;
  BEGIN
    INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, access_token)
    VALUES (gen_random_uuid(), gen_random_uuid(), 'verify-schema', 'verify-schema');
    guard_outcome := 'inserted';
  EXCEPTION WHEN OTHERS THEN
    guard_outcome := SQLERRM;
  END;
  RESET ROLE;
  IF guard_outcome LIKE '%set by the server only%' THEN
    RAISE EXCEPTION 'the 066 guard refuses a plain Meta whatsapp_config insert — migration 066';
  END IF;

  RAISE NOTICE 'schema verification passed';
END
$$;

-- Two things this file has already been burned by, both verified in CI
-- rather than assumed:
--
-- 1. It must contain EXACTLY ONE statement. `supabase db query --file`
--    sends the whole file as a prepared statement, and a second
--    top-level statement fails with the distinctly unhelpful "cannot
--    insert multiple commands into a prepared statement" (commit
--    f91a6c8). Add assertions INSIDE the DO block above; do not append
--    a second one.
--
-- 2. A RAISE in here really does fail the job. A deliberately false
--    assertion (commit 42c7db0, run 31579334056) surfaced as
--    `failed to execute query: error: ...` and exited 1. This is not a
--    decorative green tick.
