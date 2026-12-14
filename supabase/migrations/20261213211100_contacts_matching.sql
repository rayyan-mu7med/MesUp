-- MesUp: phone-contacts matching, stage 1B (separable on purpose).
--
-- LOCAL ONLY, prepared 2026-12-13. NOT applied remotely, NOT published.
-- Depends on 20261213211000_rasha_search_pin.sql (the rate limiter).
-- Apply only after Rasha's review AND an explicit Mohammed/Rasha
-- decision on the discoverability default below, following
-- docs/rasha-search-pin-contacts-apply.md. Local Postgres tests use a
-- simulated auth schema and prove SQL behaviour only; whether the
-- hosted migration role may read auth.users inside a security-definer
-- function is a precheck in the apply doc, not a fact claimed here.
--
-- The request (2026-12-13): search through the contacts actually on
-- the phone. The web cannot silently read an address book, and this
-- schema never tries: the client may send only the small batch a
-- person explicitly picked in the system contact picker, normalized
-- to E.164 on the device. Nothing here stores a contact, a name, or a
-- number: the batch exists for one function call, the rate-limit row
-- keeps only how many numbers were asked about, and the answer names
-- the position in the caller's own batch, never the number itself.
--
-- Honesty notes, kept in the code so nobody re-sells this later:
--   * A phone number is low-entropy. Hashing it would NOT make it
--     private (the whole number space is enumerable), so there is no
--     hash theatre here: numbers are matched transiently against the
--     auth record that already holds them, and stored nowhere new.
--   * The server cannot prove a batch came from a contact picker; an
--     authenticated caller could type numbers instead. The real
--     defences are the ones below: opt-in discoverability, a 50-number
--     batch, 200 numbers per caller per day, blocked hidden both ways,
--     self excluded, generic errors, and no phone in any output.
--   * "Your number is not shown" stays true. Matching is a different
--     promise -- "someone who already has your number can learn you
--     have an account" -- so it gets its own setting, default OFF in
--     this file. Nobody is discoverable until they turn it on, unless
--     Mohammed/Rasha explicitly decide another default before apply;
--     that decision changes this one default and the settings copy,
--     and it must never be flipped silently after people joined.
--   * Provider request/statement logs are outside this file's control.
--     The apply doc requires checking the hosted log settings before
--     any real number is sent; the app itself logs no number anywhere.
--
-- Errors: 42501 'contacts_unavailable', 22023 'invalid_contacts',
-- 54000 'rate_limited'. No error says whether a number has an account.

-- The opt-in. Own-row update through the existing profiles policy, one
-- more column in the update grant; reads of other people never include
-- it (every profile RPC names its columns).
alter table public.profiles
  add column discoverable_by_phone boolean not null default false;

comment on column public.profiles.discoverable_by_phone is
  'Opt-in: people who already have my number may find my profile from their contacts. The number itself is never shown or stored here.';

grant update (discoverable_by_phone) on table public.profiles to authenticated;

-- One explicitly picked batch in, positions out. p_phones are E.164
-- with a leading plus, already normalized and deduplicated by the
-- client; the server re-checks the shape, deduplicates again (the
-- first position wins), and counts distinct numbers against the daily
-- limit. auth.users.phone is compared with and without the plus
-- because the stored shape is the auth service's choice, not this
-- contract's, and matching should not break on it; no index is created on the
-- auth schema (it is not ours to alter), and a batch of at most 50
-- exact values is the bound that keeps this cheap.
create or replace function public.match_phone_contacts(p_phones text[])
returns table (
  matched_index integer,
  user_id uuid,
  username text,
  display_name text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_units integer;
begin
  if v_me is null
     or not exists (select 1 from public.profiles as mine
                   where mine.user_id = v_me) then
    raise exception using errcode = '42501', message = 'contacts_unavailable';
  end if;
  if p_phones is null
     or cardinality(p_phones) not between 1 and 50
     or exists (
       select 1 from unnest(p_phones) as phone
       where phone is null or phone !~ '^\+[1-9][0-9]{7,14}$'
     ) then
    raise exception using errcode = '22023', message = 'invalid_contacts';
  end if;
  select count(distinct substr(phone, 2))::integer into v_units
  from unnest(p_phones) as phone;
  perform private.consume_rpc_rate(v_me, 'contacts_match', v_units, 200,
                                   interval '1 day');
  return query
    with picked as (
      select substr(entry.phone, 2) as digits,
             min(entry.position)::integer as matched_index
      from unnest(p_phones) with ordinality as entry(phone, position)
      group by substr(entry.phone, 2)
    )
    select picked.matched_index, p.user_id, p.username, p.display_name
    from picked
    join auth.users as u
      on u.phone in (picked.digits, '+' || picked.digits)
     and u.phone_confirmed_at is not null
     and u.deleted_at is null
    join public.profiles as p
      on p.user_id = u.id and p.discoverable_by_phone
    where p.user_id <> v_me
      and not exists (
        select 1 from public.user_blocks as b
        where (b.blocker_id = v_me and b.blocked_id = p.user_id)
           or (b.blocker_id = p.user_id and b.blocked_id = v_me)
      )
    order by picked.matched_index;
end
$$;

revoke all on function public.match_phone_contacts(text[]) from public, anon;
grant execute on function public.match_phone_contacts(text[]) to authenticated;

-- No table, no policy, no Realtime, no stored contact. Turning the
-- setting off takes effect on the very next call, because there is no
-- copy anywhere to expire.
