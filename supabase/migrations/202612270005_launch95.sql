-- Launch-95 additive staging migration. DO NOT RUN in production without
-- explicit owner approval. Token switches remain OFF; no contract/minimum set.
create table if not exists public.alert_outbox (
  id bigint generated always as identity primary key,
  user_id uuid not null, rule_version int not null,
  event_id text not null, channel text not null default 'in-app',
  status text not null default 'pending' check (status in ('pending','delivered','suppressed','corrected')),
  attempts int not null default 0, next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(), delivered_at timestamptz,
  unique (user_id, rule_version, event_id, channel)
);
alter table public.alert_outbox enable row level security;
revoke all on public.alert_outbox from anon, authenticated;
grant select, insert, update on public.alert_outbox to service_role;

create table if not exists public.token_grants (
  user_id uuid not null, wallet text not null check (wallet ~ '^0x[0-9a-f]{40}$'),
  revision bigint not null, checked_at timestamptz not null,
  expires_at timestamptz not null, block_number bigint,
  primary key (user_id), unique (wallet)
);
alter table public.token_grants enable row level security;
revoke all on public.token_grants from anon, authenticated;
grant select, insert, update, delete on public.token_grants to service_role;
