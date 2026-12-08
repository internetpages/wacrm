-- ============================================================
-- 065_ai_embeddings_provider.sql — Gemini knowledge-base embeddings
--
-- The knowledge base could only be embedded with an OpenAI key
-- (text-embedding-3-small). Accounts can now pick Gemini
-- (gemini-embedding-2 at 1536 dims) instead.
--
-- OpenAI and Gemini vectors live in incompatible spaces, so:
--   1. ai_configs.embeddings_provider says which API the stored
--      embeddings key belongs to.
--   2. ai_knowledge_chunks.embedding_model tags every vector with the
--      model that produced it (existing vectors are OpenAI's).
--   3. match_ai_knowledge_semantic compares only vectors of the query's
--      model. After a provider switch, old vectors are skipped (lexical
--      search still covers them) until Reindex re-embeds them.
-- ============================================================

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS embeddings_provider text NOT NULL DEFAULT 'openai';

ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_embeddings_provider_check;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_embeddings_provider_check
  CHECK (embeddings_provider IN ('openai', 'gemini'));

ALTER TABLE ai_knowledge_chunks
  ADD COLUMN IF NOT EXISTS embedding_model text;

UPDATE ai_knowledge_chunks
  SET embedding_model = 'openai:text-embedding-3-small'
  WHERE embedding IS NOT NULL AND embedding_model IS NULL;

-- Replace the 3-argument function (030, made SECURITY INVOKER in 032)
-- with one that also takes the query's embedding model. Dropping the old
-- signature means a stale caller fails loudly and falls back to lexical
-- search, rather than comparing across vector spaces.
DROP FUNCTION IF EXISTS public.match_ai_knowledge_semantic(uuid, text, integer);

CREATE OR REPLACE FUNCTION public.match_ai_knowledge_semantic(
  p_account_id      uuid,
  p_query_embedding text,
  p_match_count     integer,
  p_embedding_model text
)
RETURNS TABLE (id uuid, content text, distance real) AS $$
  SELECT c.id,
         c.content,
         (c.embedding <=> p_query_embedding::vector(1536)) AS distance
  FROM ai_knowledge_chunks c
  WHERE c.account_id = p_account_id
    AND c.embedding IS NOT NULL
    AND c.embedding_model = p_embedding_model
  ORDER BY c.embedding <=> p_query_embedding::vector(1536)
  LIMIT GREATEST(p_match_count, 0);
$$ LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_semantic(uuid, text, integer, text) TO authenticated, service_role;
