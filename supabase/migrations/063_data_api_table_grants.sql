-- ============================================================
-- Data API grants on public tables, written out explicitly
-- ============================================================
-- Supabase used to grant SELECT, INSERT, UPDATE and DELETE on every new
-- public table to anon, authenticated and service_role through the
-- schema's default privileges. Every migration before this one relied on
-- that and never granted anything, leaving row-level security (enabled
-- on every table) to decide who sees which row.
--
-- Newer projects, and the CLI's local stack, no longer do this
-- (Supabase changelog "Breaking change: tables not exposed to Data and
-- GraphQL API automatically", discussion #45329). On such a project
-- every migration still applies cleanly, but the API roles cannot read
-- or write a single table: sign-in works, then the dashboard reports
-- "Could not load your permissions" (permission denied for table
-- profiles), and server routes using the service-role key fail the
-- same way.
--
-- This migration restores the previous grants explicitly, so both kinds
-- of project end up with the same privileges:
--
-- 1. Table and sequence grants for the three API roles, as the old
--    defaults gave them. RLS is unchanged and still filters every row;
--    tables meant for the service role only (openwa_send_slots,
--    openwa_session_secrets, ...) have RLS enabled and no policies, so
--    anon and authenticated still get nothing from them.
-- 2. The two table-level restrictions earlier migrations made are
--    re-applied: users may update notifications.read_at only (027), and
--    pending_message_statuses is service-role only (054).
-- 3. The same defaults for tables and sequences created by later
--    migrations, so a future table does not need its own GRANT to be
--    usable.
--
-- Functions are left alone on purpose. EXECUTE is still granted to
-- PUBLIC by Postgres's global default, and the RPCs that restrict it
-- (007, 018, 019, 025, 037, 044, 059, 062, ...) grant exactly the roles
-- that call them. A blanket grant here would undo those restrictions.
--
-- On a project that still has the old defaults this changes nothing.
-- Idempotent — safe to re-run.
-- ============================================================

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public
  TO anon, authenticated, service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public
  TO anon, authenticated, service_role;

-- 027: clients may only mark a notification read.
REVOKE UPDATE ON notifications FROM authenticated;
GRANT UPDATE (read_at) ON notifications TO authenticated;

-- 054: written only by the webhook, with the service-role key.
REVOKE ALL ON TABLE pending_message_statuses FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO anon, authenticated, service_role;
