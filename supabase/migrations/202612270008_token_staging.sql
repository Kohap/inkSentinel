-- InkSentinel token staging (token-kit): additive, pending, switches OFF.
-- DO NOT RUN without explicit owner approval. No contract, listing, minimum
-- or burn amount is set here; server logic lives in
-- functions/_lib/token-staging.ts and is the only writer.
create table if not exists public.token_launch_record (
  id int primary key check (id = 1),
  revision bigint not null default 1 check (revision >= 1),
  version bigint not null default 1 check (version >= 1),
  chain_id int not null default 57073 check (chain_id = 57073),
  state text not null default 'pending' check (state in ('pending','checking','paused')),
  team_allocation_bps int not null default 0 check (team_allocation_bps = 0),
  -- Full revisioned record (identity/policy/approvals/switches) as validated
  -- by token-staging.ts; switches are mirrored below for constraint checks.
  record jsonb not null default '{"product":"InkSentinel","revision":1,"version":1,"chainId":57073,"state":"pending","teamAllocationBps":0,"allocationVerified":false,"distribution":null,"contract":null,"factory":null,"creator":null,"launchTransaction":null,"poolId":null,"decimals":null,"canonicalBlockHash":null,"listingUrl":null,"minimumBaseUnits":null,"burnBaseUnitsPerReport":null,"verifiedBurnMethod":null,"approvals":{"identity":null,"listing":null,"pro":null,"burns":null},"switches":{"publishIdentity":false,"openListing":false,"grantPro":false,"acceptBurns":false}}'::jsonb,
  publish_identity boolean not null default false,
  open_listing boolean not null default false,
  grant_pro boolean not null default false,
  accept_burns boolean not null default false,
  check (not open_listing or publish_identity),
  check (not grant_pro or publish_identity),
  check (not accept_burns or (publish_identity and grant_pro)),
  check (state <> 'paused' or not (publish_identity or open_listing or grant_pro or accept_burns)),
  updated_at timestamptz not null default now()
);
insert into public.token_launch_record (id) values (1) on conflict (id) do nothing;

create table if not exists public.token_launch_audit (
  id bigint generated always as identity primary key,
  actor text not null,
  action text not null check (action in
    ('propose','approve-identity','approve-listing','approve-pro','approve-burns',
     'enable-identity','enable-listing','enable-pro','enable-burns',
     'disable-identity','disable-listing','disable-pro','disable-burns','pause')),
  prior_revision bigint not null, new_revision bigint not null,
  prior_version bigint not null, new_version bigint not null,
  evidence_digest text, created_at timestamptz not null default now()
);

-- Atomic compare-and-swap on (revision, version) with audit in the same
-- transaction. A lost CAS raises; callers must re-read, never retry blindly.
create or replace function public.token_launch_write(
  p_expected_revision bigint, p_expected_version bigint,
  p_record jsonb, p_actor text, p_action text, p_evidence_digest text
) returns bigint language plpgsql security definer set search_path = public as $$
declare v_version bigint; v_revision bigint;
begin
  update public.token_launch_record
     set record = p_record,
         revision = (p_record->>'revision')::bigint,
         version = (p_record->>'version')::bigint,
         chain_id = (p_record->>'chainId')::int,
         state = p_record->>'state',
         team_allocation_bps = (p_record->>'teamAllocationBps')::int,
         publish_identity = (p_record->'switches'->>'publishIdentity')::boolean,
         open_listing = (p_record->'switches'->>'openListing')::boolean,
         grant_pro = (p_record->'switches'->>'grantPro')::boolean,
         accept_burns = (p_record->'switches'->>'acceptBurns')::boolean,
         updated_at = now()
   where id = 1 and revision = p_expected_revision and version = p_expected_version
     and (p_record->>'version')::bigint = p_expected_version + 1
     and (p_record->>'revision')::bigint >= p_expected_revision
   returning version, revision into v_version, v_revision;
  if v_version is null then raise exception 'token record revision conflict'; end if;
  insert into public.token_launch_audit
    (actor, action, prior_revision, new_revision, prior_version, new_version, evidence_digest)
  values (p_actor, p_action, p_expected_revision, v_revision,
          p_expected_version, v_version, p_evidence_digest);
  return v_version;
end $$;

-- Advanced Mode credit accounting. Simulated fixtures only until a reviewed
-- burn mechanism exists; rows carry simulated=true and no code path submits
-- a transaction. Uniqueness makes double-credit impossible at the DB layer.
create table if not exists public.token_burn_intents (
  id text primary key,
  user_id uuid not null, wallet text not null,
  revision bigint not null, amount_base_units numeric not null check (amount_base_units > 0),
  method text not null,
  state text not null default 'open'
    check (state in ('open','confirmed','failed','needs-review','expired')),
  simulated boolean not null default true check (simulated),
  created_at timestamptz not null default now(), expires_at timestamptz not null
);
create table if not exists public.token_credit_ledger (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  kind text not null check (kind in ('earn','reserve','settle','restore')),
  ref text not null,
  chain_id int check (chain_id = 57073),
  tx_hash text, log_index int check (log_index >= 0),
  simulated boolean not null default true check (simulated),
  created_at timestamptz not null default now(),
  -- One earn per chain transaction log; one entry per kind+ref per user.
  unique (user_id, kind, ref)
);
create unique index if not exists token_credit_earn_once
  on public.token_credit_ledger (chain_id, tx_hash, log_index)
  where kind = 'earn';
create table if not exists public.token_credit_reservations (
  report_request_id text primary key,
  user_id uuid not null,
  state text not null default 'reserved' check (state in ('reserved','settled','restored')),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);

alter table public.token_launch_record enable row level security;
alter table public.token_launch_audit enable row level security;
alter table public.token_burn_intents enable row level security;
alter table public.token_credit_ledger enable row level security;
alter table public.token_credit_reservations enable row level security;
-- No anon/authenticated policies: server-only, service role writes.
revoke all on public.token_launch_record, public.token_launch_audit,
  public.token_burn_intents, public.token_credit_ledger,
  public.token_credit_reservations from anon, authenticated;
grant select, insert, update on public.token_launch_record to service_role;
grant select, insert on public.token_launch_audit, public.token_credit_ledger to service_role;
grant select, insert, update on public.token_burn_intents, public.token_credit_reservations to service_role;
revoke all on function public.token_launch_write(bigint,bigint,jsonb,text,text,text)
  from public, anon, authenticated;
grant execute on function public.token_launch_write(bigint,bigint,jsonb,text,text,text) to service_role;
