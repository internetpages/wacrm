-- ============================================================
-- 064_ai_deepseek_gemini_providers.sql — allow DeepSeek and Google
-- Gemini as AI reply providers
--
-- Both are native providers with fixed OpenAI-compatible endpoints (no
-- base_url), so only the provider CHECKs change. The openai_compatible
-- base_url CHECK from 046 is left as it is.
-- ============================================================

ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_provider_check;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'deepseek', 'gemini', 'openai_compatible'));

ALTER TABLE ai_usage_log
  DROP CONSTRAINT IF EXISTS ai_usage_log_provider_check;

ALTER TABLE ai_usage_log
  ADD CONSTRAINT ai_usage_log_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'deepseek', 'gemini', 'openai_compatible'));
