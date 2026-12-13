-- MesUp Phase C: private direct media (compressed image, voice note,
-- document) for existing direct conversations only.
--
-- Local preparation only, 2026-12-13. NOT applied remotely, no remote
-- bucket created. Apply only to mesup-dev following
-- docs/direct-media-apply.md (read-only prechecks first; stop if the
-- bucket, table, policies or RPCs already exist unexpectedly, or if the
-- hosted storage schema differs from what this file assumes). Local
-- PGlite execution uses supabase/tests/local_storage_harness.sql, a
-- test-only simulation: it proves SQL/RLS/RPC behaviour, NOT the hosted
-- Storage API, TUS uploads, signed URLs, bucket limit enforcement by the
-- Storage service, or the exact metadata keys that service writes. The
-- live two-account gate in the apply doc must verify metadata 'size' and
-- 'mimetype' before anyone relies on finalize, let alone claims
-- readiness.
--
-- Architecture rules carried over:
-- - Browser -> Supabase RPC/Storage directly: zero Worker requests for
--   normal messaging and media, no polling. Realtime publication is
--   unchanged (messages INSERT + user_inbox only); the client refetches
--   one bounded page and asks Storage for short-lived signed URLs.
-- - No end-to-end encryption claim: files sit in a private Supabase
--   Storage bucket, captions in Postgres. A signed URL works for anyone
--   holding it until it expires, even if access is revoked meanwhile.
-- - Default deny: RLS on message_attachments with NO anon/authenticated
--   grants or policies at all; clients reach it only through the RPCs
--   below and the storage.objects policy helpers.
-- - Reserve -> upload exact server-generated paths -> finalize. The
--   INSERT storage policy deliberately does NOT inspect object metadata
--   (its timing/contents at policy time are not a documented contract);
--   the bucket's file_size_limit and allowed_mime_types plus finalize's
--   exact metadata verification are the gate. Bounded abuse risk: a
--   signed-in user can park up to 3 unexpired pending reservations of
--   bucket-legal but unfinalizable bytes at their own exact paths until
--   expiry/cleanup, counted against their quota the whole time. MIME is
--   client-declared and there is NO antivirus or content scanning in
--   this phase; a spoofed document is possible and the UI must not claim
--   files are scanned.
-- - No video, GIF, SVG, HTML, ZIP or executables in this phase.
-- - Quotas (docs/reliability-and-quotas.md: 1 GB free Storage): reserved
--   plus stored bytes, thumbnails included, pending/ready and
--   deleted/cancelled-not-yet-cleaned all counted, 100 MiB per user and
--   800 MiB global. Reservations: max 3 unexpired pending per user, 10
--   per 10 minutes, 50 per 24 hours, 30-minute pending expiry. Orphans
--   are cleaned by the uploader's client (list/acknowledge RPCs); there
--   is no scheduled server cleanup yet, so an abandoned account's bytes
--   stay counted until an operator decision.
--
-- Compatibility: get_direct_messages and get_direct_messages_v2 become
-- text-only, so a cached old UI never sees an empty media body (its
-- quoted-reply body becomes a display label instead). Conversation
-- list, pin, stars and search return a display body for live media
-- (caption, else an Arabic label or the filename). Edit and forward
-- stay text-only. delete_message_for_everyone also revokes the
-- attachment, so an old client cannot leave media readable. Every
-- replaced function keeps its exact signature and return type.

-- ------------------------------------------------------------------ helpers
-- MIME -> stored extension, the single map for paths and filename checks.
create or replace function private.direct_media_extension(p_mime_type text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_mime_type
    when 'image/webp' then 'webp'
    when 'image/jpeg' then 'jpg'
    when 'audio/webm' then 'webm'
    when 'application/pdf' then 'pdf'
    when 'text/plain' then 'txt'
    when 'text/csv' then 'csv'
    when 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      then 'docx'
    when 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      then 'xlsx'
    when 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
      then 'pptx'
    when 'application/vnd.oasis.opendocument.text' then 'odt'
    when 'application/vnd.oasis.opendocument.spreadsheet' then 'ods'
    when 'application/vnd.oasis.opendocument.presentation' then 'odp'
  end
$$;

revoke all on function private.direct_media_extension(text) from public, anon;
grant execute on function private.direct_media_extension(text) to authenticated;

-- What a list, quote, pin, star or search row shows for a message: the
-- text itself, a media caption, else an Arabic label / the filename.
-- A tombstone shows '' (existing behaviour); no message shows null.
create or replace function private.message_display_body(
  p_kind text,
  p_body text,
  p_original_name text,
  p_deleted_at timestamptz
)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_kind is null then null
    when p_deleted_at is not null then ''
    when p_kind = 'text' then p_body
    when btrim(coalesce(p_body, '')) <> '' then p_body
    when p_kind = 'image' then 'صورة'
    when p_kind = 'voice' then 'رسالة صوتية'
    when p_kind = 'document' then coalesce(p_original_name, 'مستند')
    else p_body
  end
$$;

revoke all on function private.message_display_body(text, text, text, timestamptz)
  from public, anon, authenticated;

-- ---------------------------------------------------------- message kinds
-- (The apply doc prechecks that both auto-generated / existing constraint
-- names really are these and that every existing row is text.)
alter table public.messages drop constraint messages_kind_check;
alter table public.messages
  add constraint messages_kind_check
    check (kind in ('text', 'image', 'voice', 'document'));

alter table public.messages drop constraint messages_body_check;
alter table public.messages
  add constraint messages_body_check check (
    (deleted_at is not null and body = '')
    or (deleted_at is null and kind = 'text'
        and char_length(btrim(body)) between 1 and 4000)
    or (deleted_at is null and kind <> 'text'
        and char_length(btrim(body)) <= 1000)
  );

-- --------------------------------------------------------------- attachments
-- One attachment per message. A row exists from reservation (pending, no
-- message yet) through ready, and stays as deleted/cancelled until its
-- Storage objects are confirmed gone (cleaned_at), so quota accounting
-- never loses track of bytes. Composite FKs prove the uploader is a
-- participant and the message is in the same conversation.
create table public.message_attachments (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null,
  uploader_id uuid not null,
  message_id uuid,
  client_message_id uuid not null,
  kind text not null check (kind in ('image', 'voice', 'document')),
  mime_type text not null,
  size_bytes bigint not null check (size_bytes > 0),
  object_path text not null unique,
  thumbnail_path text,
  thumbnail_mime_type text,
  thumbnail_size_bytes bigint,
  original_name text,
  width integer,
  height integer,
  duration_ms integer,
  waveform smallint[],
  state text not null default 'pending'
    check (state in ('pending', 'ready', 'deleted', 'cancelled')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  finalized_at timestamptz,
  deleted_at timestamptz,
  cancelled_at timestamptz,
  cleaned_at timestamptz,
  foreign key (conversation_id, uploader_id)
    references public.conversation_participants (conversation_id, user_id)
    on delete cascade,
  foreign key (conversation_id, message_id)
    references public.messages (conversation_id, id)
    on delete cascade,
  constraint message_attachments_uploader_client_unique
    unique (uploader_id, client_message_id),
  constraint message_attachments_state_shape check (
    (state = 'pending' and message_id is null and finalized_at is null
      and deleted_at is null and cancelled_at is null and cleaned_at is null)
    or (state = 'ready' and message_id is not null
      and finalized_at is not null and deleted_at is null
      and cancelled_at is null and cleaned_at is null)
    or (state = 'deleted' and message_id is not null
      and finalized_at is not null and deleted_at is not null
      and cancelled_at is null)
    or (state = 'cancelled' and message_id is null and finalized_at is null
      and deleted_at is null and cancelled_at is not null)
  ),
  constraint message_attachments_kind_shape check (
    (kind = 'image'
      and mime_type in ('image/webp', 'image/jpeg')
      and size_bytes <= 2097152
      and thumbnail_path is not null
      and thumbnail_mime_type in ('image/webp', 'image/jpeg')
      and thumbnail_size_bytes between 1 and 131072
      and width between 1 and 1600 and height between 1 and 1600
      and original_name is null and duration_ms is null and waveform is null)
    or (kind = 'voice'
      and mime_type = 'audio/webm'
      and size_bytes <= 4194304
      and duration_ms between 500 and 300000
      and waveform is not null
      and array_ndims(waveform) = 1 and array_lower(waveform, 1) = 1
      and cardinality(waveform) between 16 and 64
      and array_position(waveform, null::smallint) is null
      and 0 <= all (waveform) and 100 >= all (waveform)
      and thumbnail_path is null and thumbnail_mime_type is null
      and thumbnail_size_bytes is null
      and original_name is null and width is null and height is null)
    or (kind = 'document'
      and mime_type in (
        'application/pdf', 'text/plain', 'text/csv',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'application/vnd.oasis.opendocument.text',
        'application/vnd.oasis.opendocument.spreadsheet',
        'application/vnd.oasis.opendocument.presentation')
      and size_bytes <= 10485760
      and original_name is not null
      and original_name = btrim(original_name)
      and char_length(original_name) between 1 and 180
      and position('/' in original_name) = 0
      and position('\' in original_name) = 0
      and original_name !~ '[[:cntrl:]]'
      and right(lower(original_name),
                char_length(private.direct_media_extension(mime_type)) + 1)
          = '.' || private.direct_media_extension(mime_type)
      and char_length(original_name)
          > char_length(private.direct_media_extension(mime_type)) + 1
      and thumbnail_path is null and thumbnail_mime_type is null
      and thumbnail_size_bytes is null
      and width is null and height is null
      and duration_ms is null and waveform is null)
  )
);

create unique index message_attachments_message_unique
  on public.message_attachments (message_id) where message_id is not null;
create unique index message_attachments_thumbnail_path_unique
  on public.message_attachments (thumbnail_path)
  where thumbnail_path is not null;
create index message_attachments_pending_idx
  on public.message_attachments (uploader_id, expires_at)
  where state = 'pending';
create index message_attachments_uploader_recent_idx
  on public.message_attachments (uploader_id, created_at desc);
create index message_attachments_quota_idx
  on public.message_attachments (uploader_id) where cleaned_at is null;
create index message_attachments_cleanup_idx
  on public.message_attachments (uploader_id, created_at)
  where state in ('cancelled', 'deleted') and cleaned_at is null;
create index message_attachments_conversation_idx
  on public.message_attachments (conversation_id, created_at desc);

comment on table public.message_attachments is
  'Direct media reservations and attachments. RPC/Storage-policy access only; no client grants.';

alter table public.message_attachments enable row level security;
revoke all on table public.message_attachments from public, anon, authenticated;
-- No policies on purpose: RLS with no grant and no policy is default deny.

-- The attachment JSON contract, exactly these keys, waveform as a JSON
-- array of numbers or null.
create or replace function private.attachment_json(
  p_attachment public.message_attachments
)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case when (p_attachment).id is null then null else jsonb_build_object(
    'id', (p_attachment).id,
    'kind', (p_attachment).kind,
    'mime_type', (p_attachment).mime_type,
    'size_bytes', (p_attachment).size_bytes,
    'object_path', (p_attachment).object_path,
    'thumbnail_path', (p_attachment).thumbnail_path,
    'thumbnail_mime_type', (p_attachment).thumbnail_mime_type,
    'thumbnail_size_bytes', (p_attachment).thumbnail_size_bytes,
    'original_name', (p_attachment).original_name,
    'width', (p_attachment).width,
    'height', (p_attachment).height,
    'duration_ms', (p_attachment).duration_ms,
    'waveform', to_jsonb((p_attachment).waveform)
  ) end
$$;

revoke all on function private.attachment_json(public.message_attachments)
  from public, anon, authenticated;

-- One row builder behind get_direct_messages_v3 and finalize, so their
-- shapes can never drift. Callers do the participant/ownership checks;
-- this is private and granted to nobody. Attachment only for live ready
-- media; a tombstone has body '' and attachment null. A quoted live
-- message shows its display body, a quoted tombstone null.
create or replace function private.direct_message_rows_v3(
  p_me uuid,
  p_conversation_id uuid,
  p_message_id uuid,
  p_cursor_created timestamptz,
  p_cursor_id uuid,
  p_limit integer,
  p_exclude_hidden boolean
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  client_message_id uuid,
  kind text,
  body text,
  created_at timestamptz,
  edited_at timestamptz,
  deleted_at timestamptz,
  forwarded boolean,
  reply_to_message_id uuid,
  reply_sender_id uuid,
  reply_body text,
  starred boolean,
  reactions jsonb,
  attachment jsonb
)
language sql
stable
security definer
set search_path = ''
as $$
  select m.id, m.conversation_id, m.sender_id, m.client_message_id,
         m.kind, m.body, m.created_at, m.edited_at, m.deleted_at,
         m.forwarded, m.reply_to_message_id, quoted.sender_id,
         case when quoted.id is not null and quoted.deleted_at is null
              then private.message_display_body(
                     quoted.kind, quoted.body,
                     quoted_attachment.original_name, quoted.deleted_at)
         end,
         exists (select 1 from public.starred_messages as s
                 where s.user_id = p_me and s.message_id = m.id),
         coalesce(reaction.items, '[]'::jsonb),
         private.attachment_json(a)
  from public.messages as m
  left join public.message_attachments as a
    on a.message_id = m.id and a.state = 'ready' and m.deleted_at is null
  left join public.messages as quoted on quoted.id = m.reply_to_message_id
  left join public.message_attachments as quoted_attachment
    on quoted_attachment.message_id = quoted.id
   and quoted_attachment.state = 'ready'
  left join lateral (
    select jsonb_agg(jsonb_build_object(
             'user_id', r.user_id, 'emoji', r.emoji)
           order by r.created_at, r.user_id) as items
    from public.message_reactions as r
    where r.message_id = m.id
  ) as reaction on true
  where m.conversation_id = p_conversation_id
    and (p_message_id is null or m.id = p_message_id)
    and (not p_exclude_hidden
         or not exists (
           select 1 from public.hidden_messages as h
           where h.user_id = p_me and h.message_id = m.id))
    and (p_cursor_created is null
         or (m.created_at, m.id) < (p_cursor_created, p_cursor_id))
  order by m.created_at desc, m.id desc
  limit p_limit
$$;

revoke all on function private.direct_message_rows_v3(
  uuid, uuid, uuid, timestamptz, uuid, integer, boolean)
  from public, anon, authenticated;

-- Tombstone shared by delete_message_for_everyone and the media delete:
-- body gone, tools cleared, attachment revoked in the same transaction
-- (storage SELECT for participants dies with state 'ready'), other
-- participant signalled through the existing inbox row.
create or replace function private.tombstone_direct_message(
  p_conversation_id uuid,
  p_message_id uuid,
  p_other uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.messages as m
     set body = '', deleted_at = now(), reply_to_message_id = null
   where m.id = p_message_id;
  update public.message_attachments as a
     set state = 'deleted', deleted_at = now()
   where a.message_id = p_message_id and a.state = 'ready';
  delete from public.message_reactions as r where r.message_id = p_message_id;
  delete from public.starred_messages as s where s.message_id = p_message_id;
  delete from public.pinned_messages as p
   where p.conversation_id = p_conversation_id and p.message_id = p_message_id;
  perform private.touch_inbox(p_other, p_conversation_id, 'message');
end
$$;

revoke all on function private.tombstone_direct_message(uuid, uuid, uuid)
  from public, anon, authenticated;

-- ------------------------------------------------------------ storage bucket
-- Plain insert on purpose: the apply doc stops if this bucket already
-- exists, rather than silently adopting or updating an unknown bucket.
-- Private; Storage enforces file_size_limit and allowed_mime_types.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'mesup-direct-media', 'mesup-direct-media', false, 10485760,
  array[
    'image/webp', 'image/jpeg', 'audio/webm',
    'application/pdf', 'text/plain', 'text/csv',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation'
  ]
);

-- Policy helpers: exact bucket, exact object name, nothing pattern-based.
-- Security definer because authenticated has no grant on
-- message_attachments; execute is granted only so policies can evaluate.
create or replace function private.can_upload_direct_media(
  p_bucket_id text,
  p_name text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_bucket_id = 'mesup-direct-media' and exists (
    select 1 from public.message_attachments as a
    where a.uploader_id = auth.uid()
      and a.state = 'pending'
      and a.expires_at > now()
      and p_name in (a.object_path, a.thumbnail_path)
  )
$$;

create or replace function private.can_read_direct_media(
  p_bucket_id text,
  p_name text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_bucket_id = 'mesup-direct-media' and exists (
    select 1 from public.message_attachments as a
    where p_name in (a.object_path, a.thumbnail_path)
      and (
        -- Live ready media for a participant who has not hidden it.
        (a.state = 'ready'
         and exists (
           select 1 from public.messages as m
           where m.id = a.message_id and m.deleted_at is null)
         and exists (
           select 1 from public.conversation_participants as p
           where p.conversation_id = a.conversation_id
             and p.user_id = auth.uid())
         and not exists (
           select 1 from public.hidden_messages as h
           where h.user_id = auth.uid() and h.message_id = a.message_id))
        -- The uploader's own not-ready objects, for retry and for the
        -- SELECT half of a Storage remove. Never the other participant.
        or (a.uploader_id = auth.uid()
            and a.state in ('pending', 'cancelled', 'deleted'))
      )
  )
$$;

create or replace function private.can_delete_direct_media(
  p_bucket_id text,
  p_name text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_bucket_id = 'mesup-direct-media' and exists (
    select 1 from public.message_attachments as a
    where a.uploader_id = auth.uid()
      and a.state in ('pending', 'cancelled', 'deleted')
      and p_name in (a.object_path, a.thumbnail_path)
  )
$$;

revoke all on function private.can_upload_direct_media(text, text)
  from public, anon;
revoke all on function private.can_read_direct_media(text, text)
  from public, anon;
revoke all on function private.can_delete_direct_media(text, text)
  from public, anon;
grant execute on function private.can_upload_direct_media(text, text)
  to authenticated;
grant execute on function private.can_read_direct_media(text, text)
  to authenticated;
grant execute on function private.can_delete_direct_media(text, text)
  to authenticated;

-- Upload: own exact pending unexpired path only. Metadata is not read
-- here (see the header); bucket limits plus finalize are the gate.
create policy mesup_direct_media_insert_own_pending
  on storage.objects
  for insert to authenticated
  with check (private.can_upload_direct_media(bucket_id, name));

-- Download and signed-URL creation are governed by SELECT. A signed URL
-- then works until its expiry even if this policy stops matching, so the
-- client must keep expiries short.
create policy mesup_direct_media_select_participant
  on storage.objects
  for select to authenticated
  using (private.can_read_direct_media(bucket_id, name));

-- Cleanup only, never a ready object: deleting media for everyone goes
-- through the RPC first, which revokes the attachment, then removes.
create policy mesup_direct_media_delete_own_not_ready
  on storage.objects
  for delete to authenticated
  using (private.can_delete_direct_media(bucket_id, name));

-- No UPDATE policy on purpose: no overwrite, upsert or move.

-- ---------------------------------------------------------------------- RPCs
-- Error contract, stable tokens only, no provider detail:
--   22023 invalid_media / media_upload_expired / media_upload_incomplete
--         / media_metadata_mismatch / delete_window_expired
--   42501 conversation_unavailable / message_unavailable / media_unavailable
--   54000 rate_limited / media_pending_limit / media_quota_exceeded

create or replace function public.get_direct_media_capabilities()
returns table (
  bucket_id text,
  image_max_bytes bigint,
  thumbnail_max_bytes bigint,
  voice_max_bytes bigint,
  voice_max_duration_ms integer,
  document_max_bytes bigint,
  caption_max_length integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select 'mesup-direct-media'::text, 2097152::bigint, 131072::bigint,
         4194304::bigint, 300000, 10485760::bigint, 1000
$$;

create or replace function public.reserve_direct_media_upload(
  p_conversation_id uuid,
  p_client_message_id uuid,
  p_kind text,
  p_mime_type text,
  p_size_bytes bigint,
  p_thumbnail_mime_type text default null,
  p_thumbnail_size_bytes bigint default null,
  p_original_name text default null,
  p_width integer default null,
  p_height integer default null,
  p_duration_ms integer default null,
  p_waveform smallint[] default null
)
returns table (
  attachment_id uuid,
  bucket_id text,
  object_path text,
  thumbnail_path text,
  expires_at timestamptz,
  state text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_other uuid;
  v_name text := case when p_original_name is null then null
                      else btrim(p_original_name) end;
  v_valid boolean;
  v_existing public.message_attachments%rowtype;
  v_id uuid;
  v_bytes bigint;
begin
  if v_me is null or p_conversation_id is null or p_client_message_id is null
     or p_kind is null or p_mime_type is null or p_size_bytes is null then
    raise exception using errcode = '22023', message = 'invalid_media';
  end if;

  -- The same strict shape as the table check, decided here so the client
  -- gets invalid_media, never a constraint name.
  v_valid := case p_kind
    when 'image' then
      p_mime_type in ('image/webp', 'image/jpeg')
      and p_size_bytes between 1 and 2097152
      and p_thumbnail_mime_type in ('image/webp', 'image/jpeg')
      and p_thumbnail_size_bytes between 1 and 131072
      and p_width between 1 and 1600 and p_height between 1 and 1600
      and v_name is null and p_duration_ms is null and p_waveform is null
    when 'voice' then
      p_mime_type = 'audio/webm'
      and p_size_bytes between 1 and 4194304
      and p_duration_ms between 500 and 300000
      and p_waveform is not null
      and array_ndims(p_waveform) = 1 and array_lower(p_waveform, 1) = 1
      and cardinality(p_waveform) between 16 and 64
      and array_position(p_waveform, null::smallint) is null
      and 0 <= all (p_waveform) and 100 >= all (p_waveform)
      and p_thumbnail_mime_type is null and p_thumbnail_size_bytes is null
      and v_name is null and p_width is null and p_height is null
    when 'document' then
      private.direct_media_extension(p_mime_type) is not null
      and p_mime_type not in ('image/webp', 'image/jpeg', 'audio/webm')
      and p_size_bytes between 1 and 10485760
      and v_name is not null
      and char_length(v_name) between 1 and 180
      and position('/' in v_name) = 0
      and position('\' in v_name) = 0
      and v_name !~ '[[:cntrl:]]'
      and right(lower(v_name),
                char_length(private.direct_media_extension(p_mime_type)) + 1)
          = '.' || private.direct_media_extension(p_mime_type)
      and char_length(v_name)
          > char_length(private.direct_media_extension(p_mime_type)) + 1
      and p_thumbnail_mime_type is null and p_thumbnail_size_bytes is null
      and p_width is null and p_height is null
      and p_duration_ms is null and p_waveform is null
    else false
  end;
  if v_valid is not true then
    raise exception using errcode = '22023', message = 'invalid_media';
  end if;

  v_other := private.direct_other_user(p_conversation_id, v_me);
  if v_other is null or private.pair_blocked(v_me, v_other) then
    raise exception using errcode = '42501', message = 'conversation_unavailable';
  end if;

  -- One lock serializes reservations, so pending/rate/quota counts and
  -- the idempotency check cannot race. Reservation volume is tiny.
  perform pg_advisory_xact_lock(hashtext('mesup_direct_media_reserve'));

  select * into v_existing from public.message_attachments as a
  where a.uploader_id = v_me and a.client_message_id = p_client_message_id;
  if found then
    if v_existing.state not in ('pending', 'ready')
       or v_existing.conversation_id <> p_conversation_id
       or v_existing.kind <> p_kind
       or v_existing.mime_type <> p_mime_type
       or v_existing.size_bytes <> p_size_bytes
       or v_existing.thumbnail_mime_type is distinct from p_thumbnail_mime_type
       or v_existing.thumbnail_size_bytes is distinct from p_thumbnail_size_bytes
       or v_existing.original_name is distinct from v_name
       or v_existing.width is distinct from p_width
       or v_existing.height is distinct from p_height
       or v_existing.duration_ms is distinct from p_duration_ms
       or v_existing.waveform is distinct from p_waveform then
      raise exception using errcode = '22023', message = 'invalid_media';
    end if;
    return query select v_existing.id, 'mesup-direct-media'::text,
      v_existing.object_path, v_existing.thumbnail_path,
      v_existing.expires_at, v_existing.state;
    return;
  end if;

  -- A client id already spent on a text message can never finalize.
  if exists (select 1 from public.messages as m
             where m.sender_id = v_me
               and m.client_message_id = p_client_message_id) then
    raise exception using errcode = '22023', message = 'invalid_media';
  end if;

  if (select count(*) from public.message_attachments as a
      where a.uploader_id = v_me and a.state = 'pending'
        and a.expires_at > now()) >= 3 then
    raise exception using errcode = '54000', message = 'media_pending_limit';
  end if;
  if (select count(*) from public.message_attachments as a
      where a.uploader_id = v_me
        and a.created_at > now() - interval '10 minutes') >= 10
     or (select count(*) from public.message_attachments as a
         where a.uploader_id = v_me
           and a.created_at > now() - interval '24 hours') >= 50 then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;

  v_bytes := p_size_bytes + coalesce(p_thumbnail_size_bytes, 0);
  if (select coalesce(sum(a.size_bytes + coalesce(a.thumbnail_size_bytes, 0)), 0)
      from public.message_attachments as a
      where a.uploader_id = v_me and a.cleaned_at is null) + v_bytes > 104857600
     or (select coalesce(sum(a.size_bytes + coalesce(a.thumbnail_size_bytes, 0)), 0)
         from public.message_attachments as a
         where a.cleaned_at is null) + v_bytes > 838860800 then
    raise exception using errcode = '54000', message = 'media_quota_exceeded';
  end if;

  v_id := gen_random_uuid();
  insert into public.message_attachments (
    id, conversation_id, uploader_id, client_message_id, kind, mime_type,
    size_bytes, object_path, thumbnail_path, thumbnail_mime_type,
    thumbnail_size_bytes, original_name, width, height, duration_ms,
    waveform, expires_at)
  values (
    v_id, p_conversation_id, v_me, p_client_message_id, p_kind, p_mime_type,
    p_size_bytes,
    'direct/' || p_conversation_id || '/' || v_me || '/' || v_id
      || '/original.' || private.direct_media_extension(p_mime_type),
    case when p_kind = 'image'
         then 'direct/' || p_conversation_id || '/' || v_me || '/' || v_id
              || '/thumbnail.'
              || private.direct_media_extension(p_thumbnail_mime_type)
    end,
    p_thumbnail_mime_type, p_thumbnail_size_bytes, v_name, p_width, p_height,
    p_duration_ms, p_waveform, now() + interval '30 minutes')
  returning * into v_existing;

  return query select v_existing.id, 'mesup-direct-media'::text,
    v_existing.object_path, v_existing.thumbnail_path,
    v_existing.expires_at, v_existing.state;
end
$$;

create or replace function public.finalize_direct_media_upload(
  p_attachment_id uuid,
  p_caption text default '',
  p_reply_to_message_id uuid default null
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  client_message_id uuid,
  kind text,
  body text,
  created_at timestamptz,
  edited_at timestamptz,
  deleted_at timestamptz,
  forwarded boolean,
  reply_to_message_id uuid,
  reply_sender_id uuid,
  reply_body text,
  starred boolean,
  reactions jsonb,
  attachment jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_caption text := btrim(coalesce(p_caption, ''));
  v_attachment public.message_attachments%rowtype;
  v_other uuid;
  v_object record;
  v_inserted public.messages%rowtype;
  v_expected record;
begin
  if v_me is null or p_attachment_id is null
     or char_length(v_caption) > 1000 then
    raise exception using errcode = '22023', message = 'invalid_media';
  end if;

  select * into v_attachment from public.message_attachments as a
  where a.id = p_attachment_id and a.uploader_id = v_me
  for update;
  if not found or v_attachment.state in ('cancelled', 'deleted') then
    raise exception using errcode = '42501', message = 'media_unavailable';
  end if;
  if v_attachment.state = 'ready' then
    -- Idempotent retry: the existing message, never a duplicate, even if
    -- the pair has since blocked each other or the sender hid it.
    return query select * from private.direct_message_rows_v3(
      v_me, v_attachment.conversation_id, v_attachment.message_id,
      null, null, 1, false);
    return;
  end if;
  if v_attachment.expires_at <= now() then
    raise exception using errcode = '22023', message = 'media_upload_expired';
  end if;

  v_other := private.direct_other_user(v_attachment.conversation_id, v_me);
  if v_other is null or private.pair_blocked(v_me, v_other) then
    raise exception using errcode = '42501', message = 'conversation_unavailable';
  end if;
  if p_reply_to_message_id is not null and not exists (
    select 1 from public.messages as target
    where target.conversation_id = v_attachment.conversation_id
      and target.id = p_reply_to_message_id
      and target.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = target.id)
  ) then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;

  -- Exact objects, exact metadata. The hosted Storage service is expected
  -- to write metadata 'size' and 'mimetype'; the apply gate verifies that
  -- live before this is relied on. Casts are guarded so a strange shape is
  -- media_metadata_mismatch, never a raw cast error.
  for v_expected in
    select v_attachment.object_path as path,
           v_attachment.size_bytes as size_bytes,
           v_attachment.mime_type as mime_type
    union all
    select v_attachment.thumbnail_path, v_attachment.thumbnail_size_bytes,
           v_attachment.thumbnail_mime_type
    where v_attachment.thumbnail_path is not null
  loop
    select o.metadata into v_object from storage.objects as o
    where o.bucket_id = 'mesup-direct-media' and o.name = v_expected.path;
    if not found then
      raise exception using errcode = '22023', message = 'media_upload_incomplete';
    end if;
    if (case when v_object.metadata ->> 'size' ~ '^[0-9]{1,18}$'
             then (v_object.metadata ->> 'size')::bigint end)
         is distinct from v_expected.size_bytes
       or (v_object.metadata ->> 'mimetype') is distinct from v_expected.mime_type
    then
      raise exception using errcode = '22023', message = 'media_metadata_mismatch';
    end if;
  end loop;

  if (select count(*) from public.messages as m
      where m.sender_id = v_me
        and m.created_at > now() - interval '1 minute') >= 60 then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;

  insert into public.messages (
    conversation_id, sender_id, client_message_id, kind, body,
    reply_to_message_id)
  values (v_attachment.conversation_id, v_me, v_attachment.client_message_id,
          v_attachment.kind, v_caption, p_reply_to_message_id)
  on conflict on constraint messages_sender_client_unique do nothing
  returning * into v_inserted;
  if v_inserted.id is null then
    -- The client id was spent on another message after reservation.
    raise exception using errcode = '22023', message = 'invalid_media';
  end if;

  update public.message_attachments as a
     set state = 'ready', message_id = v_inserted.id, finalized_at = now()
   where a.id = v_attachment.id;
  update public.conversations
     set last_message_id = v_inserted.id,
         last_activity_at = greatest(last_activity_at, v_inserted.created_at)
   where conversations.id = v_attachment.conversation_id;
  perform private.touch_inbox(v_other, v_attachment.conversation_id, 'message');

  return query select * from private.direct_message_rows_v3(
    v_me, v_attachment.conversation_id, v_inserted.id, null, null, 1, false);
end
$$;

create or replace function public.get_direct_messages_v3(
  p_conversation_id uuid,
  p_cursor_created timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 40
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  client_message_id uuid,
  kind text,
  body text,
  created_at timestamptz,
  edited_at timestamptz,
  deleted_at timestamptz,
  forwarded boolean,
  reply_to_message_id uuid,
  reply_sender_id uuid,
  reply_body text,
  starred boolean,
  reactions jsonb,
  attachment jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or not private.is_participant(p_conversation_id)
     or ((p_cursor_created is null) <> (p_cursor_id is null)) then
    return;
  end if;
  return query select * from private.direct_message_rows_v3(
    v_me, p_conversation_id, null, p_cursor_created, p_cursor_id,
    least(greatest(coalesce(p_limit, 40), 1), 40), true);
end
$$;

create or replace function public.cancel_direct_media_upload(
  p_attachment_id uuid
)
returns table (
  attachment_id uuid,
  bucket_id text,
  object_path text,
  thumbnail_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_attachment public.message_attachments%rowtype;
begin
  select * into v_attachment from public.message_attachments as a
  where a.id = p_attachment_id and a.uploader_id = v_me
  for update;
  if v_me is null or not found
     or v_attachment.state not in ('pending', 'cancelled') then
    raise exception using errcode = '42501', message = 'media_unavailable';
  end if;
  if v_attachment.state = 'pending' then
    update public.message_attachments as a
       set state = 'cancelled', cancelled_at = now()
     where a.id = v_attachment.id;
  end if;
  return query select v_attachment.id, 'mesup-direct-media'::text,
    v_attachment.object_path, v_attachment.thumbnail_path;
end
$$;

create or replace function public.delete_direct_media_for_everyone(
  p_conversation_id uuid,
  p_message_id uuid
)
returns table (
  attachment_id uuid,
  bucket_id text,
  object_path text,
  thumbnail_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_other uuid;
  v_message public.messages%rowtype;
  v_attachment public.message_attachments%rowtype;
begin
  v_other := private.direct_other_user(p_conversation_id, v_me);
  select * into v_message from public.messages as m
  where m.conversation_id = p_conversation_id and m.id = p_message_id;
  select * into v_attachment from public.message_attachments as a
  where a.message_id = p_message_id and a.uploader_id = v_me
  for update;
  if v_me is null or v_other is null or v_message.id is null
     or v_message.sender_id <> v_me or v_message.kind = 'text'
     or v_attachment.id is null then
    raise exception using errcode = '42501', message = 'media_unavailable';
  end if;
  if v_message.deleted_at is null then
    if v_message.created_at <= now() - interval '2 days' then
      raise exception using errcode = '22023', message = 'delete_window_expired';
    end if;
    perform private.tombstone_direct_message(
      p_conversation_id, p_message_id, v_other);
  elsif v_attachment.state = 'ready' then
    -- Idempotent own tombstone; never leave the attachment readable.
    update public.message_attachments as a
       set state = 'deleted', deleted_at = now()
     where a.id = v_attachment.id;
  end if;
  return query select v_attachment.id, 'mesup-direct-media'::text,
    v_attachment.object_path, v_attachment.thumbnail_path;
end
$$;

create or replace function public.acknowledge_direct_media_cleanup(
  p_attachment_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_attachment public.message_attachments%rowtype;
begin
  select * into v_attachment from public.message_attachments as a
  where a.id = p_attachment_id and a.uploader_id = v_me
    and a.state in ('cancelled', 'deleted')
  for update;
  if v_me is null or not found then
    return false;
  end if;
  if exists (
    select 1 from storage.objects as o
    where o.bucket_id = 'mesup-direct-media'
      and o.name in (v_attachment.object_path, v_attachment.thumbnail_path)
  ) then
    return false;
  end if;
  update public.message_attachments as a
     set cleaned_at = coalesce(a.cleaned_at, now())
   where a.id = v_attachment.id;
  return true;
end
$$;

create or replace function public.list_direct_media_cleanup(
  p_limit integer default 10
)
returns table (
  attachment_id uuid,
  bucket_id text,
  object_path text,
  thumbnail_path text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    return;
  end if;
  return query
    select a.id, 'mesup-direct-media'::text, a.object_path, a.thumbnail_path
    from public.message_attachments as a
    where a.uploader_id = v_me
      and a.state in ('cancelled', 'deleted')
      and a.cleaned_at is null
    order by a.created_at, a.id
    limit least(greatest(coalesce(p_limit, 10), 1), 10);
end
$$;

-- ------------------------------------------------- compatibility (same shapes)
-- Old reads become text-only; labels where an old UI shows one line.

create or replace function public.get_direct_messages(
  p_conversation_id uuid,
  p_cursor_created timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 40
)
returns table (
  id uuid,
  sender_id uuid,
  client_message_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.is_participant(p_conversation_id)
     or ((p_cursor_created is null) <> (p_cursor_id is null)) then
    return;
  end if;
  return query
    select m.id, m.sender_id, m.client_message_id, m.body, m.created_at
    from public.messages as m
    where m.conversation_id = p_conversation_id
      and m.kind = 'text'
      and m.deleted_at is null
      and (p_cursor_created is null
           or (m.created_at, m.id) < (p_cursor_created, p_cursor_id))
    order by m.created_at desc, m.id desc
    limit least(greatest(coalesce(p_limit, 40), 1), 40);
end
$$;

create or replace function public.get_direct_messages_v2(
  p_conversation_id uuid,
  p_cursor_created timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 40
)
returns table (
  id uuid,
  sender_id uuid,
  client_message_id uuid,
  body text,
  created_at timestamptz,
  edited_at timestamptz,
  deleted_at timestamptz,
  forwarded boolean,
  reply_to_message_id uuid,
  reply_sender_id uuid,
  reply_body text,
  starred boolean,
  reactions jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or not private.is_participant(p_conversation_id)
     or ((p_cursor_created is null) <> (p_cursor_id is null)) then
    return;
  end if;
  return query
    select m.id, m.sender_id, m.client_message_id, m.body, m.created_at,
           m.edited_at, m.deleted_at, m.forwarded, m.reply_to_message_id,
           quoted.sender_id,
           case when quoted.id is not null and quoted.deleted_at is null
                then private.message_display_body(
                       quoted.kind, quoted.body,
                       quoted_attachment.original_name, quoted.deleted_at)
           end,
           exists (select 1 from public.starred_messages as s
                   where s.user_id = v_me and s.message_id = m.id),
           coalesce(reaction.items, '[]'::jsonb)
    from public.messages as m
    left join public.messages as quoted on quoted.id = m.reply_to_message_id
    left join public.message_attachments as quoted_attachment
      on quoted_attachment.message_id = quoted.id
     and quoted_attachment.state = 'ready'
    left join lateral (
      select jsonb_agg(jsonb_build_object(
               'user_id', r.user_id, 'emoji', r.emoji)
             order by r.created_at, r.user_id) as items
      from public.message_reactions as r
      where r.message_id = m.id
    ) as reaction on true
    where m.conversation_id = p_conversation_id
      and m.kind = 'text'
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
      and (p_cursor_created is null
           or (m.created_at, m.id) < (p_cursor_created, p_cursor_id))
    order by m.created_at desc, m.id desc
    limit least(greatest(coalesce(p_limit, 40), 1), 40);
end
$$;

create or replace function public.list_direct_conversations(
  p_cursor_activity timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 30
)
returns table (
  conversation_id uuid,
  other_user_id uuid,
  other_username text,
  other_display_name text,
  muted boolean,
  archived boolean,
  unread_count bigint,
  last_message_id uuid,
  last_message_sender_id uuid,
  last_message_body text,
  last_activity_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 30);
begin
  if v_me is null
     or ((p_cursor_activity is null) <> (p_cursor_id is null)) then
    return;
  end if;
  return query
    select c.id,
           other.user_id, other.username, other.display_name,
           mine.muted, mine.archived,
           coalesce(unread.total, 0),
           last_message.id, last_message.sender_id,
           private.message_display_body(last_message.kind, last_message.body,
             last_attachment.original_name, last_message.deleted_at),
           c.last_activity_at
    from public.conversation_participants as mine
    join public.conversations as c on c.id = mine.conversation_id
    join public.profiles as other
      on other.user_id = case when c.direct_user_low = v_me
                              then c.direct_user_high else c.direct_user_low end
    left join public.messages as last_message on last_message.id = c.last_message_id
    left join public.message_attachments as last_attachment
      on last_attachment.message_id = last_message.id
    left join public.messages as read_message
      on read_message.id = mine.last_read_message_id
    left join lateral (
      select count(*) as total
      from public.messages as m
      where m.conversation_id = c.id
        and m.sender_id <> v_me
        and (read_message.id is null
             or (m.created_at, m.id) > (read_message.created_at, read_message.id))
    ) as unread on true
    where mine.user_id = v_me
      and (p_cursor_activity is null
           or (c.last_activity_at, c.id) < (p_cursor_activity, p_cursor_id))
    order by c.last_activity_at desc, c.id desc
    limit v_limit;
end
$$;

create or replace function public.get_pinned_direct_message(p_conversation_id uuid)
returns table (
  message_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz,
  pinned_by uuid,
  pinned_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.is_participant(p_conversation_id) then
    return;
  end if;
  return query
    select m.id, m.sender_id,
           private.message_display_body(m.kind, m.body, a.original_name,
                                        m.deleted_at),
           m.created_at, p.pinned_by, p.pinned_at
    from public.pinned_messages as p
    join public.messages as m on m.id = p.message_id
    left join public.message_attachments as a
      on a.message_id = m.id and a.state = 'ready'
    where p.conversation_id = p_conversation_id
      and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = auth.uid() and h.message_id = m.id);
end
$$;

create or replace function public.list_starred_messages(
  p_limit integer default 30
)
returns table (
  conversation_id uuid,
  message_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz,
  starred_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    return;
  end if;
  return query
    select s.conversation_id, m.id, m.sender_id,
           private.message_display_body(m.kind, m.body, a.original_name,
                                        m.deleted_at),
           m.created_at, s.created_at
    from public.starred_messages as s
    join public.messages as m on m.id = s.message_id
    left join public.message_attachments as a
      on a.message_id = m.id and a.state = 'ready'
    where s.user_id = v_me and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
    order by s.created_at desc, s.message_id desc
    limit least(greatest(coalesce(p_limit, 30), 1), 30);
end
$$;

-- Same bounds and participant-only join; a live media row also matches its
-- caption, document filename, or Arabic kind label, and shows its display
-- body. position() keeps % and _ literal.
create or replace function public.search_messages(
  p_query text,
  p_conversation_id uuid default null,
  p_limit integer default 20
)
returns table (
  conversation_id uuid,
  message_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_query text := btrim(coalesce(p_query, ''));
begin
  if v_me is null or char_length(v_query) not between 2 and 100 then
    return;
  end if;
  return query
    select m.conversation_id, m.id, m.sender_id,
           private.message_display_body(m.kind, m.body, a.original_name,
                                        m.deleted_at),
           m.created_at
    from public.conversation_participants as mine
    join public.messages as m on m.conversation_id = mine.conversation_id
    left join public.message_attachments as a
      on a.message_id = m.id and a.state = 'ready'
    where mine.user_id = v_me
      and (p_conversation_id is null
           or m.conversation_id = p_conversation_id)
      and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
      and (position(lower(v_query) in lower(m.body)) > 0
           or (a.original_name is not null
               and position(lower(v_query) in lower(a.original_name)) > 0)
           or position(lower(v_query) in case m.kind
                when 'image' then 'صورة'
                when 'voice' then 'رسالة صوتية'
                when 'document' then 'مستند'
                else '' end) > 0)
    order by m.created_at desc, m.id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 20);
end
$$;

-- Edit and forward stay text-only; media is message_unavailable here and
-- the UI hides both tools for media.
create or replace function public.edit_direct_message(
  p_conversation_id uuid,
  p_message_id uuid,
  p_body text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_other uuid;
  v_message public.messages%rowtype;
  v_edited_at timestamptz;
begin
  if char_length(btrim(coalesce(p_body, ''))) not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'invalid_message';
  end if;
  v_other := private.direct_other_user(p_conversation_id, v_me);
  select * into v_message from public.messages as m
  where m.conversation_id = p_conversation_id and m.id = p_message_id;
  if v_me is null or v_other is null or v_message.id is null
     or v_message.sender_id <> v_me or v_message.deleted_at is not null
     or v_message.kind <> 'text' then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  if v_message.created_at <= now() - interval '15 minutes' then
    raise exception using errcode = '22023', message = 'edit_window_expired';
  end if;

  update public.messages as m
     set body = btrim(p_body), edited_at = now()
   where m.id = p_message_id
  returning m.edited_at into v_edited_at;
  perform private.touch_inbox(v_other, p_conversation_id, 'message');
  return v_edited_at;
end
$$;

create or replace function public.forward_direct_message(
  p_source_conversation_id uuid,
  p_source_message_id uuid,
  p_target_conversation_id uuid,
  p_client_message_id uuid
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  client_message_id uuid,
  body text,
  created_at timestamptz,
  forwarded boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_body text;
  v_sent record;
begin
  if v_me is null
     or private.direct_other_user(p_source_conversation_id, v_me) is null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  select m.body into v_body
  from public.messages as m
  where m.conversation_id = p_source_conversation_id
    and m.id = p_source_message_id
    and m.kind = 'text'
    and m.deleted_at is null
    and not exists (
      select 1 from public.hidden_messages as h
      where h.user_id = v_me and h.message_id = m.id);
  if v_body is null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;

  select * into v_sent from public.send_direct_message(
    p_target_conversation_id, p_client_message_id, v_body);
  update public.messages as m set forwarded = true where m.id = v_sent.id;

  return query select v_sent.id, v_sent.conversation_id, v_sent.sender_id,
    v_sent.client_message_id, v_sent.body, v_sent.created_at, true;
end
$$;

-- Same tombstone as before, plus the attachment is revoked in the same
-- transaction, so an old client deleting media cannot leave it readable.
-- The bytes are then the uploader's cleanup list's problem.
create or replace function public.delete_message_for_everyone(
  p_conversation_id uuid,
  p_message_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_other uuid;
  v_message public.messages%rowtype;
begin
  v_other := private.direct_other_user(p_conversation_id, v_me);
  select * into v_message from public.messages as m
  where m.conversation_id = p_conversation_id and m.id = p_message_id;
  if v_me is null or v_other is null or v_message.id is null
     or v_message.sender_id <> v_me then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  if v_message.deleted_at is not null then
    return true;  -- idempotent retry of your own tombstone
  end if;
  if v_message.created_at <= now() - interval '2 days' then
    raise exception using errcode = '22023', message = 'delete_window_expired';
  end if;

  perform private.tombstone_direct_message(
    p_conversation_id, p_message_id, v_other);
  return true;
end
$$;

-- -------------------------------------------------------------------- grants
-- Replaced functions keep their existing grants; only the new RPCs need
-- these. Replies, reactions, stars, pin, delete-for-me and read state
-- already work for media rows unchanged.
revoke all on function public.get_direct_media_capabilities() from public, anon;
revoke all on function public.reserve_direct_media_upload(
  uuid, uuid, text, text, bigint, text, bigint, text, integer, integer,
  integer, smallint[]) from public, anon;
revoke all on function public.finalize_direct_media_upload(uuid, text, uuid)
  from public, anon;
revoke all on function public.get_direct_messages_v3(
  uuid, timestamptz, uuid, integer) from public, anon;
revoke all on function public.cancel_direct_media_upload(uuid) from public, anon;
revoke all on function public.delete_direct_media_for_everyone(uuid, uuid)
  from public, anon;
revoke all on function public.acknowledge_direct_media_cleanup(uuid)
  from public, anon;
revoke all on function public.list_direct_media_cleanup(integer)
  from public, anon;

grant execute on function public.get_direct_media_capabilities() to authenticated;
grant execute on function public.reserve_direct_media_upload(
  uuid, uuid, text, text, bigint, text, bigint, text, integer, integer,
  integer, smallint[]) to authenticated;
grant execute on function public.finalize_direct_media_upload(uuid, text, uuid)
  to authenticated;
grant execute on function public.get_direct_messages_v3(
  uuid, timestamptz, uuid, integer) to authenticated;
grant execute on function public.cancel_direct_media_upload(uuid) to authenticated;
grant execute on function public.delete_direct_media_for_everyone(uuid, uuid)
  to authenticated;
grant execute on function public.acknowledge_direct_media_cleanup(uuid)
  to authenticated;
grant execute on function public.list_direct_media_cleanup(integer)
  to authenticated;

-- No Realtime publication change on purpose: a media message is a messages
-- INSERT plus the existing user_inbox signal, and the client refetches one
-- bounded v3 page. message_attachments and storage.objects are never
-- published.
