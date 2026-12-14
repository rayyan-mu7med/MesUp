-- MesUp Phase 3 rollback (manual, NOT a migration, never automatic).
-- DESTRUCTIVE: drops all Phase 3 product tables and their data. Run only on
-- mesup-dev, only with an explicit decision, and only before real users
-- depend on the data (or after a verified backup). Does not touch Auth
-- users, auth-spike tables, D1, or signups. Tested locally on PGlite
-- PostgreSQL 17.5 after the migration (2026-12-13).

do $$
declare v_table text;
begin
  foreach v_table in array array['messages','user_inbox'] loop
    if exists (select 1 from pg_publication_tables
               where pubname='supabase_realtime' and schemaname='public'
                 and tablename=v_table) then
      execute format('alter publication supabase_realtime drop table public.%I', v_table);
    end if;
  end loop;
end $$;

drop function if exists public.get_conversation_read_state(uuid);
drop function if exists public.get_direct_messages(uuid, timestamptz, uuid, integer);
drop function if exists public.list_direct_conversations(timestamptz, uuid, integer);
drop function if exists public.mark_conversation_read(uuid, uuid);
drop function if exists public.send_direct_message(uuid, uuid, text);
drop function if exists public.create_direct_conversation(uuid);
drop function if exists public.search_profiles(text);
-- One statement: last-message/read FKs make the tables mutually dependent.
drop table if exists public.user_inbox, public.messages,
  public.conversation_participants, public.conversations,
  public.user_blocks, public.profiles;
drop function if exists private.touch_inbox(uuid, uuid, text);
drop function if exists private.is_participant(uuid);
drop function if exists private.set_updated_at();
-- private schema is dropped only if empty; if anything else lives there this
-- fails loudly instead of cascading.
drop schema if exists private;
