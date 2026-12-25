-- Sentinel Radar chain events + indexer checkpoint + official token registry.
-- Additive only. Token registry ships disabled/unlaunched; activation needs john approval.
create table if not exists public.chain_events (
  id text primary key, chain_id int not null, factory text not null, factory_label text,
  generation text, event_type text not null, launch_id text, token text, creator text,
  pool_id text, hook text, market_count int, tx_hash text not null, block_number bigint not null,
  block_hash text, log_index int not null, block_timestamp timestamptz, observed_at timestamptz not null default now(),
  source text not null default 'ink-rpc', decoder_version text, unique(chain_id, tx_hash, log_index)
);
create index if not exists chain_events_block_idx on public.chain_events(block_number desc, log_index desc);
create index if not exists chain_events_token_idx on public.chain_events(token);
create table if not exists public.indexer_checkpoints (
  name text primary key, chain_id int not null, block_number bigint not null, block_hash text,
  updated_at timestamptz not null default now(), last_error text
);
create table if not exists public.official_token_registry (
  id int primary key check (id = 1), state text not null default 'not_launched',
  chain_id int not null default 57073, contract text, creator text, factory text, launch_tx text,
  decimals int, symbol text, threshold_raw text, version int not null default 1,
  verified_at timestamptz, updated_at timestamptz not null default now()
);
insert into public.official_token_registry (id) values (1) on conflict (id) do nothing;
alter table public.chain_events enable row level security;
alter table public.indexer_checkpoints enable row level security;
alter table public.official_token_registry enable row level security;
drop policy if exists chain_events_public_read on public.chain_events;
create policy chain_events_public_read on public.chain_events for select using (true);
grant select on public.chain_events to anon, authenticated;
grant select, insert, update, delete on public.chain_events, public.indexer_checkpoints, public.official_token_registry to service_role;
