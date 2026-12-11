-- ============================================================
-- 067_ai_openrouter_provider.sql — allow OpenRouter as an AI reply
-- provider
--
-- OpenRouter is a native provider with a fixed OpenAI-compatible
-- endpoint (no base_url), so only the provider CHECKs change, as in 064.
-- ============================================================

ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_provider_check;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'deepseek', 'gemini', 'openrouter', 'openai_compatible'));

ALTER TABLE ai_usage_log
  DROP CONSTRAINT IF EXISTS ai_usage_log_provider_check;

ALTER TABLE ai_usage_log
  ADD CONSTRAINT ai_usage_log_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'deepseek', 'gemini', 'openrouter', 'openai_compatible'));
