-- TEST-ONLY: the three auth.users columns contacts matching reads,
-- added to the simulated local auth schema (local_harness.sql).
--
-- NEVER run this on hosted or local Supabase: the real auth schema
-- already has these columns and is not ours to alter. This simulation
-- is NOT proof that the hosted migration role may read auth.users
-- inside a security-definer function, nor of the shape hosted auth
-- stores a phone in; both are prechecks in
-- docs/rasha-search-pin-contacts-apply.md. Fabricated test numbers
-- only, never a real number or code.

alter table auth.users
  add column if not exists phone text,
  add column if not exists phone_confirmed_at timestamptz,
  add column if not exists deleted_at timestamptz;
