-- TEST-ONLY minimal simulation of the Supabase storage schema, so the
-- direct-media migration's bucket row, storage.objects RLS policies and
-- metadata checks can execute on plain local Postgres (PGlite).
--
-- NEVER run this on hosted or local Supabase: the real storage schema,
-- its tables, grants and the Storage API already exist there, and this
-- file would not match them. This harness is NOT proof of the hosted
-- Storage API: it proves nothing about HTTP/TUS uploads, signed URLs,
-- bucket file_size_limit / allowed_mime_types enforcement by the Storage
-- service, or the exact metadata keys the hosted service writes. Those
-- are verified only by the live two-account gate in
-- docs/direct-media-apply.md, before any readiness claim.
--
-- Only the columns the migration touches are simulated:
--   storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
--   storage.objects (id, bucket_id, name, owner, metadata)
-- anon and authenticated get table privileges here (as on Supabase, where
-- RLS is the gate), so the tests prove the policies deny, not merely that
-- a missing grant does.

create schema if not exists storage;

create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets (id),
  name text,
  owner uuid,
  metadata jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (bucket_id, name)
);

alter table storage.buckets enable row level security;
alter table storage.objects enable row level security;

grant usage on schema storage to anon, authenticated;
grant select on table storage.buckets to anon, authenticated;
grant select, insert, update, delete on table storage.objects
  to anon, authenticated;
