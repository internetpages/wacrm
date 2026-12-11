-- ============================================================
-- 069_ai_website_sync.sql — keep the knowledge base in step with the
-- business's website
--
-- An admin points the CRM at the website; a sync reads its pages and
-- stores each as a knowledge-base document, re-reading on a schedule so
-- the bot answers from what the site says today.
--
--   1. ai_website_sources — one row per website: start URL, optional
--      sitemap, include/exclude path patterns, page limit, schedule,
--      URLs the admin excluded, and the last run's result.
--   2. ai_website_sync_runs — one row per sync. Holds the run's progress
--      (crawl queue, counts, per-URL errors) so a run can be continued in
--      slices by the cron, and a lease so only one process works on it.
--      A partial unique index allows one running sync per source.
--   3. ai_knowledge_documents gains source / source_id / source_url /
--      content_hash / last_synced_at / sync_status / removed_at. Every
--      existing row becomes source = 'manual' with sync_status NULL, so
--      hand-written documents behave exactly as before.
--   4. The retrieval RPCs also return each chunk's source, URL and title
--      and leave out website pages that were removed or excluded.
--
-- RLS mirrors ai_knowledge_documents: any member reads, admin+ writes.
-- The sync itself runs with the service role.
--
-- Additive and idempotent: safe on existing data and to re-run.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Sources
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_website_sources (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_by        uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  start_url         text NOT NULL,
  sitemap_url       text,
  include_patterns  text[] NOT NULL DEFAULT '{}',
  exclude_patterns  text[] NOT NULL DEFAULT '{}',
  max_pages         integer NOT NULL DEFAULT 200 CHECK (max_pages BETWEEN 1 AND 1000),
  schedule          text NOT NULL DEFAULT 'manual' CHECK (schedule IN ('manual', 'daily', 'weekly')),
  excluded_urls     text[] NOT NULL DEFAULT '{}',
  next_sync_at      timestamptz,
  last_sync_at      timestamptz,
  last_status       text CHECK (last_status IS NULL OR last_status IN ('running', 'succeeded', 'partial', 'failed')),
  last_summary      jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_website_sources_account_id_idx
  ON ai_website_sources (account_id);
CREATE INDEX IF NOT EXISTS ai_website_sources_next_sync_idx
  ON ai_website_sources (next_sync_at)
  WHERE schedule <> 'manual';

ALTER TABLE ai_website_sources ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_website_sources_select ON ai_website_sources;
CREATE POLICY ai_website_sources_select ON ai_website_sources FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS ai_website_sources_insert ON ai_website_sources;
CREATE POLICY ai_website_sources_insert ON ai_website_sources FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS ai_website_sources_update ON ai_website_sources;
CREATE POLICY ai_website_sources_update ON ai_website_sources FOR UPDATE
  USING (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS ai_website_sources_delete ON ai_website_sources;
CREATE POLICY ai_website_sources_delete ON ai_website_sources FOR DELETE
  USING (is_account_member(account_id, 'admin'));

CREATE OR REPLACE FUNCTION public.update_ai_website_sources_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ai_website_sources_updated_at ON ai_website_sources;
CREATE TRIGGER ai_website_sources_updated_at
  BEFORE UPDATE ON ai_website_sources
  FOR EACH ROW
  EXECUTE FUNCTION public.update_ai_website_sources_updated_at();

-- ------------------------------------------------------------
-- 2. Runs
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_website_sync_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id    uuid NOT NULL REFERENCES ai_website_sources(id) ON DELETE CASCADE,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'running'
               CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  -- Crawl progress (queue, seen URLs, counts, errors); see
  -- src/lib/ai/website/engine.ts → SyncState.
  state        jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Whoever holds an unexpired lease is working on the run; the cron
  -- continues a run whose lease has lapsed (a crashed or finished slice).
  lease_until  timestamptz,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  created_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS ai_website_sync_runs_source_idx
  ON ai_website_sync_runs (source_id, started_at DESC);

-- One running sync per source: the lock.
CREATE UNIQUE INDEX IF NOT EXISTS ai_website_sync_runs_one_running
  ON ai_website_sync_runs (source_id)
  WHERE status = 'running';

ALTER TABLE ai_website_sync_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_website_sync_runs_select ON ai_website_sync_runs;
CREATE POLICY ai_website_sync_runs_select ON ai_website_sync_runs FOR SELECT
  USING (is_account_member(account_id, 'admin'));
-- No INSERT/UPDATE/DELETE policy: runs are written by the service role.

-- ------------------------------------------------------------
-- 3. Website documents
-- ------------------------------------------------------------
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';
ALTER TABLE ai_knowledge_documents
  DROP CONSTRAINT IF EXISTS ai_knowledge_documents_source_check;
ALTER TABLE ai_knowledge_documents
  ADD CONSTRAINT ai_knowledge_documents_source_check
  CHECK (source IN ('manual', 'website'));

ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS source_id uuid REFERENCES ai_website_sources(id) ON DELETE CASCADE;
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS source_url text;
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS content_hash text;
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz;
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS sync_status text;
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS sync_error text;
ALTER TABLE ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS removed_at timestamptz;

ALTER TABLE ai_knowledge_documents
  DROP CONSTRAINT IF EXISTS ai_knowledge_documents_sync_status_check;
ALTER TABLE ai_knowledge_documents
  ADD CONSTRAINT ai_knowledge_documents_sync_status_check
  CHECK (
    sync_status IS NULL
    OR sync_status IN ('active', 'removed', 'excluded', 'no_content', 'failed')
  );

-- A website document always has its source and URL; a manual one never.
ALTER TABLE ai_knowledge_documents
  DROP CONSTRAINT IF EXISTS ai_knowledge_documents_website_fields_check;
ALTER TABLE ai_knowledge_documents
  ADD CONSTRAINT ai_knowledge_documents_website_fields_check
  CHECK (
    (source = 'manual' AND source_id IS NULL AND source_url IS NULL)
    OR (source = 'website' AND source_id IS NOT NULL AND source_url IS NOT NULL)
  );

-- Upsert key: one document per account + normalised URL.
CREATE UNIQUE INDEX IF NOT EXISTS ai_knowledge_documents_website_url
  ON ai_knowledge_documents (account_id, source_url)
  WHERE source = 'website';

CREATE INDEX IF NOT EXISTS ai_knowledge_documents_source_id_idx
  ON ai_knowledge_documents (source_id)
  WHERE source_id IS NOT NULL;

-- ------------------------------------------------------------
-- 4. Retrieval RPCs: return the source with each chunk and skip
--    website pages that are not active. The OUT columns change, so the
--    functions are dropped and recreated. Bodies otherwise match 053
--    (lexical, any-term) and 065 (semantic, same embedding model only).
-- ------------------------------------------------------------
DROP FUNCTION IF EXISTS public.match_ai_knowledge_fts(uuid, text, integer);

CREATE OR REPLACE FUNCTION public.match_ai_knowledge_fts(
  p_account_id  uuid,
  p_query       text,
  p_match_count integer
)
RETURNS TABLE (
  id          uuid,
  content     text,
  rank        real,
  source      text,
  source_url  text,
  title       text
) AS $$
  WITH any_term AS (
    SELECT string_agg(
             '''' || replace(replace(lexeme, '\', '\\'), '''', '''''') || '''',
             ' | '
           )::tsquery AS query
    FROM unnest(tsvector_to_array(to_tsvector('simple', coalesce(p_query, '')))) AS lexeme
  )
  SELECT c.id,
         c.content,
         ts_rank(c.fts, any_term.query) AS rank,
         d.source,
         d.source_url,
         d.title
  FROM ai_knowledge_chunks c
  JOIN ai_knowledge_documents d ON d.id = c.document_id
  CROSS JOIN any_term
  WHERE any_term.query IS NOT NULL
    AND c.account_id = p_account_id
    AND coalesce(d.sync_status, 'active') = 'active'
    AND c.fts @@ any_term.query
  ORDER BY rank DESC
  LIMIT GREATEST(p_match_count, 0);
$$ LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_fts(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_fts(uuid, text, integer) TO authenticated, service_role;

DROP FUNCTION IF EXISTS public.match_ai_knowledge_semantic(uuid, text, integer, text);

CREATE OR REPLACE FUNCTION public.match_ai_knowledge_semantic(
  p_account_id      uuid,
  p_query_embedding text,
  p_match_count     integer,
  p_embedding_model text
)
RETURNS TABLE (
  id          uuid,
  content     text,
  distance    real,
  source      text,
  source_url  text,
  title       text
) AS $$
  SELECT c.id,
         c.content,
         (c.embedding <=> p_query_embedding::vector(1536)) AS distance,
         d.source,
         d.source_url,
         d.title
  FROM ai_knowledge_chunks c
  JOIN ai_knowledge_documents d ON d.id = c.document_id
  WHERE c.account_id = p_account_id
    AND c.embedding IS NOT NULL
    AND c.embedding_model = p_embedding_model
    AND coalesce(d.sync_status, 'active') = 'active'
  ORDER BY c.embedding <=> p_query_embedding::vector(1536)
  LIMIT GREATEST(p_match_count, 0);
$$ LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer, text) TO authenticated, service_role;

-- Grants for the new tables, matching 063 (Data API table grants).
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_website_sources TO authenticated;
GRANT ALL ON ai_website_sources TO service_role;
GRANT SELECT ON ai_website_sync_runs TO authenticated;
GRANT ALL ON ai_website_sync_runs TO service_role;

-- ------------------------------------------------------------
-- redeem_invitation: a workspace with website sources is not empty.
-- Same body as 047 plus the two new tables in the "has data" check, so
-- joining another workspace never silently deletes configured sources.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_website_sources WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_website_sync_runs WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
