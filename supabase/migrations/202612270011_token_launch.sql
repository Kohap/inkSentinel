-- DO NOT RUN without owner approval. Staging only (2026-12-27).
-- Backend-controlled pre-launch token configuration + audit history.
-- Starts PENDING: no date, countdown hidden, no contract/listing.
create table if not exists public.token_launch_config (
  id int primary key check (id = 1),
  revision int not null default 3 check (revision >= 1),
  state text not null default 'pending'
    check (state in ('pending','scheduled','verifying','live','delayed','paused')),
  launch_at timestamptz,
  countdown_visible boolean not null default false,
  delay_message text,
  pause_message text,
  verified_live boolean not null default false,
  contract text,
  listing_url text,
  chain_id int not null default 57073 check (chain_id = 57073),
  updated_by text,
  updated_at timestamptz not null default now(),
  check (state <> 'scheduled' or launch_at is not null),
  check (state <> 'live' or (verified_live and contract is not null and listing_url is not null))
);
insert into public.token_launch_config (id) values (1)
  on conflict (id) do nothing;
create table if not exists public.token_launch_audit (
  id bigint generated always as identity primary key,
  revision int not null,
  actor_id text not null,
  action text not null,
  from_state text not null,
  to_state text not null,
  note text,
  created_at timestamptz not null default now()
);
alter table public.token_launch_config enable row level security;
alter table public.token_launch_audit enable row level security;
-- No public policies: service-role (Pages Function) only. Public reads go
-- through publicLaunchConfig(), which hides candidate contract/listing.
-- Revoke explicitly too (as in 004/008): Supabase default privileges
-- may grant anon/authenticated table access at creation, and RLS with
-- no policies should not be the only wall.
revoke all on public.token_launch_config, public.token_launch_audit
  from anon, authenticated;
grant select, insert, update on public.token_launch_config to service_role;
grant select, insert on public.token_launch_audit to service_role;
