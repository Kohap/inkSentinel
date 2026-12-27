-- Security hardening (staging). DO NOT RUN in production without
-- explicit owner approval. Additive/revoking only; no data changes
-- except orphan cleanup noted below. Token/alert switches unchanged.
--
-- 1) Private tables: the browser never talks to PostgREST directly
--    (Pages Functions verify the session and use the service role,
--    filtering by user_id). The authenticated role kept
--    insert/update/delete from migration 001, so anyone holding a
--    session token + the (public-by-design) anon key could write
--    private rows directly, bypassing every handler cap (unbounded
--    watches/rules/reads, arbitrary-size report markdown). Revoke
--    writes; owner-only SELECT via the existing RLS policies stays
--    as the second wall.
revoke insert, update, delete on public.watches from authenticated;
revoke insert, update, delete on public.alert_rules from authenticated;
revoke insert, update, delete on public.preferences from authenticated;
revoke insert, update, delete on public.alert_reads from authenticated;
revoke insert, update, delete on public.saved_reports from authenticated;

-- 2) Server-only tables: RLS already denies anon/authenticated
--    (enabled, no policies), but Supabase default privileges may
--    have granted table privileges at creation time. Revoke
--    explicitly so a future permissive policy cannot expose them.
revoke all on public.privy_identities from anon, authenticated;
revoke all on public.indexer_checkpoints from anon, authenticated;
revoke all on public.official_token_registry from anon, authenticated;

-- 3) Account deletion must cascade to alert outbox rows and token
--    grants. Both tables (migration 005, staging) declared user_id
--    without a foreign key, so deleteMyData would orphan private
--    alert payloads and a wallet grant. Guarded so this file is
--    safe whether or not 005 has run; orphan rows for already
--    deleted users are removed before the constraint is added.
do $$
begin
  if to_regclass('public.alert_outbox') is not null
     and not exists (
       select 1 from pg_constraint
       where conname = 'alert_outbox_user_id_fkey'
         and conrelid = 'public.alert_outbox'::regclass
     ) then
    delete from public.alert_outbox o
      where not exists (select 1 from auth.users u where u.id = o.user_id);
    alter table public.alert_outbox
      add constraint alert_outbox_user_id_fkey
      foreign key (user_id) references auth.users (id) on delete cascade;
  end if;
  if to_regclass('public.token_grants') is not null
     and not exists (
       select 1 from pg_constraint
       where conname = 'token_grants_user_id_fkey'
         and conrelid = 'public.token_grants'::regclass
     ) then
    delete from public.token_grants g
      where not exists (select 1 from auth.users u where u.id = g.user_id);
    alter table public.token_grants
      add constraint token_grants_user_id_fkey
      foreign key (user_id) references auth.users (id) on delete cascade;
  end if;
end $$;
