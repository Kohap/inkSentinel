-- Gap-fix additive staging migration. DO NOT RUN in production without
-- explicit owner approval. Token switches remain OFF; no contract/minimum.
-- 1) Independent service heartbeat: a stopped process cannot declare
--    itself healthy because readers age the last beat themselves.
create table if not exists public.service_heartbeats (
  service text primary key check (service in
    ('feed','ingestion','scoring','monitor','alerts','auth','database','indexer')),
  last_attempt_at timestamptz, last_success_at timestamptz,
  last_error text, cadence_seconds int not null default 3600 check (cadence_seconds > 0),
  updated_at timestamptz not null default now()
);
alter table public.service_heartbeats enable row level security;
revoke all on public.service_heartbeats from anon, authenticated;
grant select, insert, update on public.service_heartbeats to service_role;

-- 2) Alert outbox host columns: payload, lease, correction link.
alter table public.alert_outbox add column if not exists payload jsonb not null default '{}'::jsonb;
alter table public.alert_outbox add column if not exists lease_until timestamptz;
alter table public.alert_outbox add column if not exists last_error text;
alter table public.alert_outbox add column if not exists corrects_event_id text;
create index if not exists alert_outbox_due_idx
  on public.alert_outbox (status, next_attempt_at) where status = 'pending';

-- Evaluation cursor persists independently of open tabs.
create table if not exists public.alert_eval_cursor (
  id int primary key check (id = 1),
  last_bucket bigint not null default 0, updated_at timestamptz not null default now()
);
insert into public.alert_eval_cursor (id) values (1) on conflict (id) do nothing;
alter table public.alert_eval_cursor enable row level security;
revoke all on public.alert_eval_cursor from anon, authenticated;
grant select, insert, update on public.alert_eval_cursor to service_role;

-- Claim due outbox rows with a lease; concurrent workers cannot
-- double-deliver the same row. Delivery still rechecks permission.
create or replace function public.claim_alert_outbox(p_limit int, p_lease_seconds int)
returns setof public.alert_outbox language plpgsql security definer
set search_path = public as $$
begin
  return query
  update public.alert_outbox o
     set lease_until = now() + make_interval(secs => greatest(p_lease_seconds, 1)),
         attempts = o.attempts + 1
   where o.id in (
     select id from public.alert_outbox
      where status = 'pending' and next_attempt_at <= now()
        and (lease_until is null or lease_until < now())
      order by next_attempt_at asc
      limit least(greatest(p_limit, 1), 500)
      for update skip locked)
  returning o.*;
end $$;
revoke all on function public.claim_alert_outbox(int,int) from public, anon, authenticated;
grant execute on function public.claim_alert_outbox(int,int) to service_role;

-- 3) Unify token registries: token_utility_registry is canonical for
--    utility; official_token_registry stays the public Radar view.
--    This view exposes one row and flags disagreement instead of
--    letting two registries silently diverge.
create or replace view public.token_registry_unified as
select
  u.chain, u.mode as utility_mode, u.revision,
  o.state as public_state,
  (u.policy ->> 'token') as policy_token,
  o.contract as public_contract,
  case
    when u.mode = 'active' and o.state <> 'active' then 'disagreement'
    when u.mode <> 'active' and o.state = 'active' then 'disagreement'
    when (u.policy ->> 'token') is distinct from o.contract
         and u.mode = 'active' then 'disagreement'
    else 'consistent'
  end as consistency
from public.token_utility_registry u
cross join public.official_token_registry o
where u.id = 1 and o.id = 1;
revoke all on public.token_registry_unified from anon, authenticated;
grant select on public.token_registry_unified to service_role;

-- Grants: bind to chain/token/block/reason for audit + revocation.
alter table public.token_grants add column if not exists chain int not null default 57073 check (chain = 57073);
alter table public.token_grants add column if not exists token text;
alter table public.token_grants add column if not exists block_hash text;
alter table public.token_grants add column if not exists reason text;
create index if not exists token_grants_expiry_idx on public.token_grants (expires_at);
