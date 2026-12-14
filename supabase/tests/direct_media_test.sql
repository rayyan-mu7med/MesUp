-- Direct-media SQL tests with fabricated users only.
--
-- Run on plain local Postgres, in this order (see local_pglite_runner.mjs):
--   supabase/tests/local_harness.sql
--   supabase/tests/local_storage_harness.sql
--   supabase/migrations/20261213145500_phase3_direct_chat.sql
--   supabase/migrations/20261213160000_message_tools.sql
--   supabase/migrations/20261213180000_direct_media.sql
--   supabase/tests/direct_media_test.sql
-- The storage harness simulates storage.buckets/objects rows only: this
-- proves SQL/RLS/RPC behaviour, NOT the hosted Storage API, TUS uploads,
-- signed URLs, bucket limit enforcement by the Storage service, or the
-- exact metadata keys that service writes (the live gate in
-- docs/direct-media-apply.md verifies those). Never run either harness on
-- Supabase. One transaction, rolls back. now() is the transaction clock,
-- so expiry/rate tests backdate rows as the local superuser.

begin;

-- Structure the apply doc also postchecks remotely.
do $$
begin
  if not exists (
    select 1 from storage.buckets
    where id = 'mesup-direct-media' and name = 'mesup-direct-media'
      and not public and file_size_limit = 10485760
      and allowed_mime_types = array[
        'image/webp', 'image/jpeg', 'audio/webm',
        'application/pdf', 'text/plain', 'text/csv',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'application/vnd.oasis.opendocument.text',
        'application/vnd.oasis.opendocument.spreadsheet',
        'application/vnd.oasis.opendocument.presentation']) then
    raise exception 'bucket is not the exact private contract';
  end if;
  if (select count(*) from pg_policies
      where schemaname = 'storage' and tablename = 'objects') <> 3
     or exists (select 1 from pg_policies
                where schemaname = 'storage' and cmd = 'UPDATE')
     or (select count(*) from pg_policies where schemaname = 'public') <> 15
     or (select count(*) from pg_tables
         where schemaname = 'public' and rowsecurity) <> 11
     or exists (select 1 from information_schema.role_table_grants
                where grantee in ('anon', 'authenticated')
                  and table_schema = 'public'
                  and table_name = 'message_attachments')
     or (select count(*) from pg_publication_tables
         where pubname = 'supabase_realtime') <> 2 then
    raise exception 'policies / RLS / grants / publication shape wrong';
  end if;
end
$$;

insert into auth.users (id) values
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222'),
  ('33333333-3333-4333-8333-333333333333');

insert into public.profiles (user_id, username, display_name) values
  ('11111111-1111-4111-8111-111111111111', 'alpha', 'Alpha'),
  ('22222222-2222-4222-8222-222222222222', 'beta', 'Beta'),
  ('33333333-3333-4333-8333-333333333333', 'gamma', 'Gamma');

create temp table media_state (k text primary key, v uuid, t text);
grant select, insert, update on media_state to authenticated;

-- A: capabilities, invalid metadata, image/voice/document happy paths.
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_ab uuid; v_ac uuid; v_r record; v_r2 record; v_m record; v_changed integer;
begin
  v_ab := public.create_direct_conversation('22222222-2222-4222-8222-222222222222');
  v_ac := public.create_direct_conversation('33333333-3333-4333-8333-333333333333');
  insert into media_state (k, v) values ('ab', v_ab), ('ac', v_ac);
  select id into v_m from public.send_direct_message(
    v_ab, 'a1000000-0000-4000-8000-000000000001', 'hello needle');
  insert into media_state (k, v) values ('text', v_m.id);

  if not exists (select 1 from public.get_direct_media_capabilities()
                 where bucket_id = 'mesup-direct-media'
                   and image_max_bytes = 2097152
                   and thumbnail_max_bytes = 131072
                   and voice_max_bytes = 4194304
                   and voice_max_duration_ms = 300000
                   and document_max_bytes = 10485760
                   and caption_max_length = 1000) then
    raise exception 'capabilities wrong';
  end if;
  begin
    perform * from public.message_attachments;
    raise exception 'direct attachment table read was allowed';
  exception when insufficient_privilege then null;
  end;

  -- SVG, oversize image, extension mismatch, path in filename, short and
  -- out-of-range waveforms: all invalid_media, none a constraint name.
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'image', 'image/svg+xml', 100, 'image/webp', 100, null, 10, 10);
    raise exception 'svg was allowed';
  exception when invalid_parameter_value then
    if sqlerrm <> 'invalid_media' then raise; end if;
  end;
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'image', 'image/webp', 2097153, 'image/webp', 100, null, 10, 10);
    raise exception 'oversize image was allowed';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'document', 'application/pdf', 100, p_original_name := 'evil.pdf.exe');
    raise exception 'extension mismatch was allowed';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'document', 'application/pdf', 100, p_original_name := '../x.pdf');
    raise exception 'slash filename was allowed';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'voice', 'audio/webm', 100, p_duration_ms := 1000,
      p_waveform := array[1,2,3]::smallint[]);
    raise exception 'short waveform was allowed';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'voice', 'audio/webm', 100, p_duration_ms := 1000,
      p_waveform := array_fill(101::smallint, array[16]));
    raise exception 'out-of-range waveform was allowed';
  exception when invalid_parameter_value then null;
  end;

  -- Image: reserve, idempotent reserve, mismatch refused.
  select * into v_r from public.reserve_direct_media_upload(v_ab,
    'a1000000-0000-4000-8000-000000000002', 'image', 'image/webp', 123456,
    'image/webp', 12345, null, 1600, 1200);
  if v_r.state <> 'pending' or v_r.bucket_id <> 'mesup-direct-media'
     or v_r.object_path <> 'direct/' || v_ab
          || '/11111111-1111-4111-8111-111111111111/' || v_r.attachment_id
          || '/original.webp'
     or v_r.thumbnail_path <> 'direct/' || v_ab
          || '/11111111-1111-4111-8111-111111111111/' || v_r.attachment_id
          || '/thumbnail.webp'
     or v_r.expires_at <> now() + interval '30 minutes' then
    raise exception 'image reservation shape wrong';
  end if;
  insert into media_state values ('img_att', v_r.attachment_id, v_r.object_path);
  insert into media_state values ('img_thumb', null, v_r.thumbnail_path);
  select * into v_r2 from public.reserve_direct_media_upload(v_ab,
    'a1000000-0000-4000-8000-000000000002', 'image', 'image/webp', 123456,
    'image/webp', 12345, null, 1600, 1200);
  if v_r2.attachment_id <> v_r.attachment_id then
    raise exception 'reserve retry duplicated a row';
  end if;
  begin
    perform * from public.reserve_direct_media_upload(v_ab,
      'a1000000-0000-4000-8000-000000000002', 'image', 'image/webp', 999,
      'image/webp', 12345, null, 1600, 1200);
    raise exception 'mismatched reserve retry was allowed';
  exception when invalid_parameter_value then null;
  end;

  -- Exact paths only in Storage.
  begin
    insert into storage.objects (bucket_id, name, metadata) values
      ('mesup-direct-media', 'direct/anywhere/else.webp',
       '{"size":1,"mimetype":"image/webp"}');
    raise exception 'unreserved storage path was allowed';
  exception when insufficient_privilege then null;
  end;
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.object_path,
     '{"size":123456,"mimetype":"image/webp"}');
  begin
    perform * from public.finalize_direct_media_upload(v_r.attachment_id);
    raise exception 'finalize without thumbnail was allowed';
  exception when invalid_parameter_value then
    if sqlerrm <> 'media_upload_incomplete' then raise; end if;
  end;
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.thumbnail_path,
     '{"size":1,"mimetype":"image/webp"}');
  begin
    perform * from public.finalize_direct_media_upload(v_r.attachment_id);
    raise exception 'metadata mismatch was allowed';
  exception when invalid_parameter_value then
    if sqlerrm <> 'media_metadata_mismatch' then raise; end if;
  end;
  -- Own pending objects may be removed and re-uploaded; no UPDATE exists.
  delete from storage.objects where name = v_r.thumbnail_path;
  get diagnostics v_changed = row_count;
  if v_changed <> 1 then raise exception 'pending remove failed'; end if;
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.thumbnail_path,
     '{"size":12345,"mimetype":"image/webp"}');

  select * into v_m from public.finalize_direct_media_upload(
    v_r.attachment_id, '  beach photo  ');
  if v_m.kind <> 'image' or v_m.body <> 'beach photo'
     or v_m.attachment ->> 'object_path' <> v_r.object_path
     or (v_m.attachment ->> 'width')::int <> 1600
     or v_m.attachment -> 'waveform' <> 'null'::jsonb
     or (select array_agg(k order by k)
         from jsonb_object_keys(v_m.attachment) as k)
        <> array['duration_ms','height','id','kind','mime_type','object_path',
                 'original_name','size_bytes','thumbnail_mime_type',
                 'thumbnail_path','thumbnail_size_bytes','waveform','width'] then
    raise exception 'finalized image row / attachment keys wrong';
  end if;
  insert into media_state (k, v) values ('img', v_m.id);
  select * into v_r2 from public.finalize_direct_media_upload(
    v_r.attachment_id, 'beach photo');
  if v_r2.id <> v_m.id then
    raise exception 'finalize retry duplicated a message';
  end if;
  -- A ready object can be neither removed nor updated, even by its owner.
  delete from storage.objects where name = v_r.object_path;
  get diagnostics v_changed = row_count;
  if v_changed <> 0 then raise exception 'ready object delete was allowed'; end if;
  update storage.objects set metadata = '{}' where name = v_r.object_path;
  get diagnostics v_changed = row_count;
  if v_changed <> 0 then raise exception 'storage update was allowed'; end if;

  -- Voice, no caption.
  select * into v_r from public.reserve_direct_media_upload(v_ab,
    'a1000000-0000-4000-8000-000000000003', 'voice', 'audio/webm', 222222,
    p_duration_ms := 12345,
    p_waveform := array[0,10,20,30,40,50,60,70,80,90,100,90,80,70,60,50]::smallint[]);
  insert into media_state values ('voice_att', v_r.attachment_id, v_r.object_path);
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.object_path,
     '{"size":222222,"mimetype":"audio/webm"}');
  select * into v_m from public.finalize_direct_media_upload(v_r.attachment_id);
  if v_m.kind <> 'voice' or v_m.body <> ''
     or jsonb_array_length(v_m.attachment -> 'waveform') <> 16
     or (v_m.attachment ->> 'duration_ms')::int <> 12345 then
    raise exception 'voice row wrong';
  end if;
  insert into media_state (k, v) values ('voice', v_m.id);
  if (select last_message_body from public.list_direct_conversations()
      where conversation_id = v_ab) <> 'رسالة صوتية' then
    raise exception 'voice list label wrong';
  end if;

  -- Document, filename case preserved; then a second document.
  select * into v_r from public.reserve_direct_media_upload(v_ab,
    'a1000000-0000-4000-8000-000000000004', 'document', 'application/pdf',
    333333, p_original_name := 'Quarterly Report.PDF');
  insert into media_state values ('doc_att', v_r.attachment_id, v_r.object_path);
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.object_path,
     '{"size":333333,"mimetype":"application/pdf"}');
  select * into v_m from public.finalize_direct_media_upload(v_r.attachment_id);
  insert into media_state (k, v) values ('doc', v_m.id);
  if (select last_message_body from public.list_direct_conversations()
      where conversation_id = v_ab) <> 'Quarterly Report.PDF' then
    raise exception 'document list label wrong';
  end if;

  select * into v_r from public.reserve_direct_media_upload(v_ab,
    'a1000000-0000-4000-8000-000000000005', 'document', 'text/plain', 4444,
    p_original_name := 'notes.txt');
  insert into media_state values ('doc2_att', v_r.attachment_id, v_r.object_path);
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.object_path,
     '{"size":4444,"mimetype":"text/plain"}');
  select * into v_m from public.finalize_direct_media_upload(
    v_r.attachment_id, 'read me');
  insert into media_state (k, v) values ('doc2', v_m.id);

  -- Old reads are text-only; v3 has everything; search finds caption,
  -- filename and Arabic labels; edit/forward refuse media.
  if (select count(*) from public.get_direct_messages(v_ab)) <> 1
     or (select count(*) from public.get_direct_messages_v2(v_ab)) <> 1
     or (select count(*) from public.get_direct_messages_v3(v_ab)) <> 5
     or (select count(*) from public.get_direct_messages_v3(v_ab, null, null, 2)) <> 2
     or (select count(*) from public.search_messages('beach')) <> 1
     or (select count(*) from public.search_messages('quarterly')) <> 1
     or (select body from public.search_messages('quarterly'))
        <> 'Quarterly Report.PDF'
     or (select count(*) from public.search_messages('صورة')) <> 1
     or (select count(*) from public.search_messages('صوتية')) <> 1
     or (select count(*) from public.search_messages('مستند')) <> 2 then
    raise exception 'old/v3 reads or media search wrong';
  end if;
  begin
    perform public.edit_direct_message(v_ab,
      (select v from media_state where k = 'img'), 'new caption');
    raise exception 'media edit was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.forward_direct_message(v_ab,
      (select v from media_state where k = 'img'), v_ac, gen_random_uuid());
    raise exception 'media forward was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

-- B: participant read, tools on media, replies both ways, hide revokes.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from media_state where k = 'ab');
  v_img uuid := (select v from media_state where k = 'img');
  v_voice uuid := (select v from media_state where k = 'voice');
  v_doc uuid := (select v from media_state where k = 'doc');
  v_r record; v_m record; v_changed integer;
begin
  if (select count(*) from storage.objects) <> 5
     or (select count(*) from public.get_direct_messages_v3(v_ab)
         where attachment is not null) <> 4 then
    raise exception 'participant cannot read ready media';
  end if;
  delete from storage.objects
   where name = (select t from media_state where k = 'doc_att');
  get diagnostics v_changed = row_count;
  if v_changed <> 0 then raise exception 'other participant removed media'; end if;

  perform public.set_message_reaction(v_ab, v_img, '🔥');
  perform public.set_message_starred(v_ab, v_doc, true);
  perform public.pin_direct_message(v_ab, v_voice);
  if (select body from public.get_pinned_direct_message(v_ab)) <> 'رسالة صوتية'
     or (select body from public.list_starred_messages())
        <> 'Quarterly Report.PDF' then
    raise exception 'pin/star labels wrong';
  end if;
  if not public.mark_conversation_read(v_ab, v_doc) then
    raise exception 'media read state wrong';
  end if;

  -- Text reply quoting voice shows the label, in v3 and in old v2.
  select * into v_m from public.send_direct_reply(v_ab,
    'b1000000-0000-4000-8000-000000000001', 'heard it', v_voice);
  if (select reply_body from public.get_direct_messages_v3(v_ab)
      where id = v_m.id) <> 'رسالة صوتية'
     or (select reply_body from public.get_direct_messages_v2(v_ab)
         where id = v_m.id) <> 'رسالة صوتية' then
    raise exception 'quoted voice label wrong';
  end if;

  -- Media reply quoting the document shows its filename.
  select * into v_r from public.reserve_direct_media_upload(v_ab,
    'b1000000-0000-4000-8000-000000000002', 'image', 'image/jpeg', 55555,
    'image/jpeg', 5555, null, 800, 600);
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.object_path,
     '{"size":55555,"mimetype":"image/jpeg"}'),
    ('mesup-direct-media', v_r.thumbnail_path,
     '{"size":5555,"mimetype":"image/jpeg"}');
  select * into v_m from public.finalize_direct_media_upload(
    v_r.attachment_id, '', v_doc);
  if v_m.reply_body <> 'Quarterly Report.PDF' or v_m.body <> ''
     or (select last_message_body from public.list_direct_conversations()
         where conversation_id = v_ab) <> 'صورة' then
    raise exception 'media reply or image list label wrong';
  end if;
  insert into media_state (k, v) values ('img_b', v_m.id);

  -- Delete-for-me revokes the Storage read too, privately.
  perform public.delete_message_for_me(v_ab, v_voice);
  if exists (select 1 from storage.objects
             where name = (select t from media_state where k = 'voice_att'))
     or exists (select 1 from public.get_direct_messages_v3(v_ab)
                where id = v_voice)
     or (select count(*) from public.get_pinned_direct_message(v_ab)) <> 0 then
    raise exception 'hidden media still readable';
  end if;
end
$$;

-- C is a stranger to AB even when handed its ids and paths.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from media_state where k = 'ab');
begin
  if (select count(*) from public.get_direct_messages_v3(v_ab)) <> 0
     or (select count(*) from storage.objects) <> 0
     or (select count(*) from public.search_messages('quarterly')) <> 0
     or (select count(*) from public.list_direct_media_cleanup()) <> 0 then
    raise exception 'stranger can see direct media';
  end if;
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'document', 'text/plain', 10, p_original_name := 'x.txt');
    raise exception 'stranger reserve was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.finalize_direct_media_upload(
      (select v from media_state where k = 'img_att'));
    raise exception 'stranger finalize was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.cancel_direct_media_upload(
      (select v from media_state where k = 'img_att'));
    raise exception 'stranger cancel was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into storage.objects (bucket_id, name, metadata) values
      ('mesup-direct-media', 'direct/evil.txt',
       '{"size":1,"mimetype":"text/plain"}');
    raise exception 'stranger storage insert was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

-- A: media delete-for-everyone + cleanup, and the old delete revoking too.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from media_state where k = 'ab');
  v_doc uuid := (select v from media_state where k = 'doc');
  v_r record; v_changed integer;
begin
  -- B hiding the voice never hid it from A.
  if not exists (select 1 from storage.objects
                 where name = (select t from media_state where k = 'voice_att')) then
    raise exception 'delete for me leaked to the sender';
  end if;

  select * into v_r from public.delete_direct_media_for_everyone(v_ab, v_doc);
  if v_r.object_path <> (select t from media_state where k = 'doc_att')
     or not exists (select 1 from public.get_direct_messages_v3(v_ab)
                    where id = v_doc and body = '' and deleted_at is not null
                      and attachment is null)
     or (select count(*) from public.list_direct_media_cleanup()
         where attachment_id = v_r.attachment_id) <> 1
     or public.acknowledge_direct_media_cleanup(v_r.attachment_id) then
    raise exception 'media tombstone / cleanup list wrong';
  end if;
  -- Idempotent own tombstone, same paths.
  if (select attachment_id
      from public.delete_direct_media_for_everyone(v_ab, v_doc))
     <> v_r.attachment_id then
    raise exception 'media delete retry wrong';
  end if;
  delete from storage.objects where name = v_r.object_path;
  get diagnostics v_changed = row_count;
  if v_changed <> 1 then
    raise exception 'deleted object remove failed';
  end if;
  if not public.acknowledge_direct_media_cleanup(v_r.attachment_id) then
    raise exception 'media cleanup acknowledgement wrong';
  end if;
  if (select count(*) from public.list_direct_media_cleanup()
      where attachment_id = v_r.attachment_id) <> 0 then
    raise exception 'cleaned row still listed';
  end if;

  -- An old client deleting media through the text-era RPC still revokes it.
  perform public.delete_message_for_everyone(v_ab,
    (select v from media_state where k = 'doc2'));
  if (select count(*) from public.list_direct_media_cleanup()) <> 1 then
    raise exception 'old delete left the attachment ready';
  end if;
end
$$;

-- B: both deleted documents are gone from Storage and v3 attachments.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from media_state where k = 'ab');
begin
  if exists (select 1 from storage.objects where name in
               (select t from media_state where k in ('doc_att', 'doc2_att')))
     or (select count(*) from public.search_messages('quarterly')) <> 0
     or (select count(*) from public.list_starred_messages()) <> 0
     or exists (select 1 from public.get_direct_messages_v3(v_ab)
                where deleted_at is not null and attachment is not null)
     or (select reply_body from public.get_direct_messages_v3(v_ab)
         where id = (select v from media_state where k = 'img_b'))
        is not null then
    raise exception 'deleted media still readable by the other participant';
  end if;
end
$$;

-- A: cancel + cleanup; a cancelled client id is spent.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from media_state where k = 'ab');
  v_r record;
begin
  select * into v_r from public.reserve_direct_media_upload(v_ab,
    'a1000000-0000-4000-8000-000000000006', 'document', 'text/csv', 123,
    p_original_name := 'data.csv');
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.object_path,
     '{"size":123,"mimetype":"text/csv"}');
  begin
    perform * from public.finalize_direct_media_upload(
      v_r.attachment_id, repeat('x', 1001));
    raise exception 'oversize caption was allowed';
  exception when invalid_parameter_value then null;
  end;
  perform * from public.cancel_direct_media_upload(v_r.attachment_id);
  perform * from public.cancel_direct_media_upload(v_r.attachment_id);
  begin
    perform * from public.finalize_direct_media_upload(v_r.attachment_id);
    raise exception 'cancelled finalize was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.reserve_direct_media_upload(v_ab,
      'a1000000-0000-4000-8000-000000000006', 'document', 'text/csv', 123,
      p_original_name := 'data.csv');
    raise exception 'cancelled client id was reusable';
  exception when invalid_parameter_value then null;
  end;
  if public.acknowledge_direct_media_cleanup(v_r.attachment_id) then
    raise exception 'cleanup acknowledged with the object present';
  end if;
  delete from storage.objects where name = v_r.object_path;
  if not public.acknowledge_direct_media_cleanup(v_r.attachment_id) then
    raise exception 'cancel cleanup failed';
  end if;

  -- One pending reservation to expire, one to strand behind a block.
  select * into v_r from public.reserve_direct_media_upload(v_ab,
    'a1000000-0000-4000-8000-000000000007', 'document', 'text/plain', 10,
    p_original_name := 'late.txt');
  insert into media_state values ('expired_att', v_r.attachment_id, v_r.object_path);
  select * into v_r from public.reserve_direct_media_upload(v_ab,
    'a1000000-0000-4000-8000-000000000008', 'document', 'text/plain', 10,
    p_original_name := 'blocked.txt');
  insert into media_state values ('blocked_att', v_r.attachment_id, v_r.object_path);
  insert into storage.objects (bucket_id, name, metadata) values
    ('mesup-direct-media', v_r.object_path,
     '{"size":10,"mimetype":"text/plain"}');
end
$$;

reset role;
update public.message_attachments set expires_at = now() - interval '1 minute'
 where id = (select v from media_state where k = 'expired_att');
-- Age A's reservations out of the 10-minute window for the limit tests.
update public.message_attachments set created_at = now() - interval '1 hour'
 where uploader_id = '11111111-1111-4111-8111-111111111111';

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_expired uuid := (select v from media_state where k = 'expired_att');
begin
  begin
    perform * from public.finalize_direct_media_upload(v_expired);
    raise exception 'expired finalize was allowed';
  exception when invalid_parameter_value then
    if sqlerrm <> 'media_upload_expired' then raise; end if;
  end;
  begin
    insert into storage.objects (bucket_id, name, metadata) values
      ('mesup-direct-media', (select t from media_state where k = 'expired_att'),
       '{"size":10,"mimetype":"text/plain"}');
    raise exception 'expired storage insert was allowed';
  exception when insufficient_privilege then null;
  end;
  -- An expired pending row can still be cancelled and cleaned.
  perform * from public.cancel_direct_media_upload(v_expired);
  if not public.acknowledge_direct_media_cleanup(v_expired) then
    raise exception 'expired cleanup failed';
  end if;
end
$$;

-- B blocks A: no new reservation, no finalize of the stranded upload.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';
insert into public.user_blocks (blocker_id, blocked_id) values
  ('22222222-2222-4222-8222-222222222222',
   '11111111-1111-4111-8111-111111111111');

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from media_state where k = 'ab');
begin
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'document', 'text/plain', 10, p_original_name := 'no.txt');
    raise exception 'reserve across a block was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.finalize_direct_media_upload(
      (select v from media_state where k = 'blocked_att'));
    raise exception 'finalize across a block was allowed';
  exception when insufficient_privilege then null;
  end;
  -- Cleanup of your own stranded upload still works.
  perform * from public.cancel_direct_media_upload(
    (select v from media_state where k = 'blocked_att'));
  delete from storage.objects
   where name = (select t from media_state where k = 'blocked_att');
  if not public.acknowledge_direct_media_cleanup(
       (select v from media_state where k = 'blocked_att')) then
    raise exception 'blocked cleanup failed';
  end if;
end
$$;

reset role;
delete from public.user_blocks;

-- Pending cap: 3 unexpired pending, the fourth is media_pending_limit.
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from media_state where k = 'ab');
  v_ids uuid[] := '{}';
  v_r record; i integer;
begin
  for i in 1..3 loop
    select * into v_r from public.reserve_direct_media_upload(v_ab,
      gen_random_uuid(), 'document', 'text/plain', 10,
      p_original_name := 'p' || i || '.txt');
    v_ids := v_ids || v_r.attachment_id;
  end loop;
  begin
    perform * from public.reserve_direct_media_upload(v_ab, gen_random_uuid(),
      'document', 'text/plain', 10, p_original_name := 'p4.txt');
    raise exception 'fourth pending reservation was allowed';
  exception when program_limit_exceeded then
    if sqlerrm <> 'media_pending_limit' then raise; end if;
  end;
  for i in 1..3 loop
    perform * from public.cancel_direct_media_upload(v_ids[i]);
    perform public.acknowledge_direct_media_cleanup(v_ids[i]);
  end loop;
end
$$;

-- Reservation rate: 10 in 10 minutes (cancelled ones count), 11th refused.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';

do $$
declare
  v_ac uuid := (select v from media_state where k = 'ac');
  v_r record; i integer;
begin
  for i in 1..10 loop
    select * into v_r from public.reserve_direct_media_upload(v_ac,
      gen_random_uuid(), 'document', 'text/plain', 10,
      p_original_name := 'r' || i || '.txt');
    perform * from public.cancel_direct_media_upload(v_r.attachment_id);
    perform public.acknowledge_direct_media_cleanup(v_r.attachment_id);
  end loop;
  begin
    perform * from public.reserve_direct_media_upload(v_ac, gen_random_uuid(),
      'document', 'text/plain', 10, p_original_name := 'r11.txt');
    raise exception 'eleventh reservation in 10 minutes was allowed';
  exception when program_limit_exceeded then
    if sqlerrm <> 'rate_limited' then raise; end if;
  end;
end
$$;

-- Quotas, representative: old cancelled-but-uncleaned 10 MiB rows seeded
-- as superuser. B at exactly 100 MiB cannot reserve; with C holding
-- another 700 MiB the 800 MiB global cap refuses A too.
reset role;
insert into public.message_attachments (
  conversation_id, uploader_id, client_message_id, kind, mime_type,
  size_bytes, object_path, original_name, state, created_at, expires_at,
  cancelled_at)
select (select v from media_state where k = 'ab'),
       '22222222-2222-4222-8222-222222222222', gen_random_uuid(), 'document',
       'application/pdf', 10485760, 'direct/fake/b/' || i, 'f.pdf',
       'cancelled', now() - interval '2 days', now() - interval '2 days',
       now() - interval '2 days'
from generate_series(1, 10) as i;
update public.message_attachments set created_at = now() - interval '1 hour'
 where uploader_id = '11111111-1111-4111-8111-111111111111';

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';

do $$
begin
  begin
    perform * from public.reserve_direct_media_upload(
      (select v from media_state where k = 'ab'), gen_random_uuid(),
      'document', 'text/plain', 10, p_original_name := 'q.txt');
    raise exception 'per-user quota was not enforced';
  exception when program_limit_exceeded then
    if sqlerrm <> 'media_quota_exceeded' then raise; end if;
  end;
end
$$;

reset role;
insert into public.message_attachments (
  conversation_id, uploader_id, client_message_id, kind, mime_type,
  size_bytes, object_path, original_name, state, created_at, expires_at,
  cancelled_at)
select (select v from media_state where k = 'ac'),
       '33333333-3333-4333-8333-333333333333', gen_random_uuid(), 'document',
       'application/pdf', 10485760, 'direct/fake/c/' || i, 'f.pdf',
       'cancelled', now() - interval '2 days', now() - interval '2 days',
       now() - interval '2 days'
from generate_series(1, 70) as i;

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
begin
  begin
    perform * from public.reserve_direct_media_upload(
      (select v from media_state where k = 'ab'), gen_random_uuid(),
      'document', 'text/plain', 10, p_original_name := 'q.txt');
    raise exception 'global quota was not enforced';
  exception when program_limit_exceeded then
    if sqlerrm <> 'media_quota_exceeded' then raise; end if;
  end;
end
$$;

-- anon: no RPC, no table, no Storage row.
reset role;
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

do $$
begin
  if (select count(*) from storage.objects) <> 0 then
    raise exception 'anon can see storage objects';
  end if;
  begin
    perform * from public.get_direct_media_capabilities();
    raise exception 'anon capabilities RPC was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.get_direct_messages_v3(
      '99999999-9999-4999-8999-999999999999');
    raise exception 'anon v3 read was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.message_attachments;
    raise exception 'anon attachment read was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into storage.objects (bucket_id, name, metadata) values
      ('mesup-direct-media', 'direct/evil.txt',
       '{"size":1,"mimetype":"text/plain"}');
    raise exception 'anon storage insert was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

rollback;
