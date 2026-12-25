-- InkSentinel domain deployment (inksentinel.xyz)
-- Supabase Postgres + Auth + RLS. Free tier friendly: hourly
-- snapshots retained 14 days, one current launches table.
--
-- Security model:
--   * launches / launch_snapshots / meta are public-read (the
--     scanner is public), writable only by the service role
--     (GitHub Actions refresh + Pages Functions server-side).
--   * Private rows (watches, alert rules, preferences, alert reads,
--     saved reports) are owner-only via RLS: auth.uid() = user_id.
--   * The browser never receives a Supabase key in this design;
--     Pages Functions verify the Supabase Auth access token and use
--     the service-role key server-side, filtering by user_id in
--     code as well. RLS is the second wall for any direct
--     PostgREST access with anon/authenticated keys.
--   * No token, payment or wallet tables exist. Nothing here can
--     move funds.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- public data

create table if not exists public.launches (
  address text primary key,
  name text not null default '',
  ticker text not null default '',
  description text not null default '',
  twitter text not null default '',
  website text not null default '',
  telegram text not null default '',
  quote_asset text not null default '',
  rail text not null default '',
  creator text not null default '',
  launch_id bigint not null default 0,
  launched_at bigint not null default 0,
  market_cap double precision not null default 0,
  -- Liquidity scoring/display use (last stable verified level while
  -- unstable); reported_liquidity is the latest Hookit figure.
  liquidity double precision not null default 0,
  reported_liquidity double precision not null default 0,
  liquidity_unstable boolean not null default false,
  floor_value double precision not null default 0,
  price_eth double precision not null default 0,
  volume24h double precision not null default 0,
  volume1h double precision not null default 0,
  trades24h bigint not null default 0,
  change24h double precision not null default 0,
  change1h double precision,
  drawdown6h double precision,
  hook_tax_bps integer,
  hooks jsonb not null default '{}'::jsonb,
  score integer not null default 50,
  band text not null default 'caution'
    check (band in ('lower', 'caution', 'high', 'extreme')),
  breakdown jsonb not null default '[]'::jsonb,
  flags jsonb not null default '[]'::jsonb,
  creator_launches integer not null default 0,
  fetched_at bigint not null default 0,
  factory text not null default '',
  pool_id text not null default '',
  market_count integer not null default 1,
  markets jsonb not null default '[]'::jsonb,
  modules jsonb not null default '{}'::jsonb,
  evolve boolean not null default false,
  evolve_fee_bps integer,
  evolve_dao boolean not null default false,
  effective_fee_bps integer,
  gated_buy boolean not null default false,
  velocity_fee boolean not null default false,
  coverage text not null default 'partial'
    check (coverage in ('complete', 'partial', 'insufficient')),
  unknowns jsonb not null default '[]'::jsonb,
  scoring_version text not null default '',
  image_cid text not null default ''
);

create index if not exists launches_creator_idx on public.launches (creator);
create index if not exists launches_volume_idx on public.launches (volume24h desc);
create index if not exists launches_score_idx on public.launches (score);
create index if not exists launches_launched_idx on public.launches (launched_at desc);

create table if not exists public.launch_snapshots (
  address text not null,
  hour_bucket bigint not null,
  captured_at bigint not null,
  name text not null default '',
  ticker text not null default '',
  creator text not null default '',
  score integer not null,
  band text not null check (band in ('lower', 'caution', 'high', 'extreme')),
  market_cap double precision not null default 0,
  -- Reported liquidity (evidence episodes are judged from).
  liquidity double precision not null default 0,
  volume24h double precision not null default 0,
  trades24h bigint not null default 0,
  effective_fee_bps integer,
  coverage text not null default 'partial'
    check (coverage in ('complete', 'partial', 'insufficient')),
  hooks jsonb not null default '{}'::jsonb,
  evolve boolean not null default false,
  gated_buy boolean not null default false,
  velocity_fee boolean not null default false,
  primary key (address, hour_bucket)
);

create index if not exists launch_snapshots_bucket_idx
  on public.launch_snapshots (hour_bucket);
create index if not exists launch_snapshots_creator_idx
  on public.launch_snapshots (creator);

create table if not exists public.meta (
  key text primary key,
  value text not null
);

-- ---------------------------------------------------------------- private data

create table if not exists public.watches (
  user_id uuid not null references auth.users (id) on delete cascade,
  address text not null,
  watched boolean not null default true,
  note text not null default '',
  added_at_ms bigint not null default 0,
  primary key (user_id, address)
);

create table if not exists public.alert_rules (
  user_id uuid not null references auth.users (id) on delete cascade,
  address text not null,
  preset text not null default 'custom',
  config jsonb not null default '{}'::jsonb,
  revisions jsonb not null default '[]'::jsonb,
  active boolean not null default true,
  paused_at bigint,
  pauses jsonb not null default '[]'::jsonb,
  deleted_at bigint,
  created_at bigint not null default 0,
  updated_at bigint not null default 0,
  primary key (user_id, address)
);

create table if not exists public.preferences (
  user_id uuid not null references auth.users (id) on delete cascade,
  key text not null,
  value text not null,
  primary key (user_id, key)
);

create table if not exists public.alert_reads (
  user_id uuid not null references auth.users (id) on delete cascade,
  event_key text not null,
  read_at bigint not null default 0,
  primary key (user_id, event_key)
);

create table if not exists public.saved_reports (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  address text not null,
  name text not null default '',
  ticker text not null default '',
  score integer not null default 0,
  band text not null default 'caution'
    check (band in ('lower', 'caution', 'high', 'extreme')),
  markdown text not null,
  created_at bigint not null
);

create index if not exists saved_reports_user_idx
  on public.saved_reports (user_id, created_at desc, id desc);

-- ---------------------------------------------------------------- RLS

alter table public.launches enable row level security;
alter table public.launch_snapshots enable row level security;
alter table public.meta enable row level security;
alter table public.watches enable row level security;
alter table public.alert_rules enable row level security;
alter table public.preferences enable row level security;
alter table public.alert_reads enable row level security;
alter table public.saved_reports enable row level security;

-- Public scanner data: anyone may read, nobody writes through
-- PostgREST (the service role bypasses RLS for refresh/publish).
drop policy if exists launches_public_read on public.launches;
create policy launches_public_read on public.launches
  for select to anon, authenticated using (true);

drop policy if exists snapshots_public_read on public.launch_snapshots;
create policy snapshots_public_read on public.launch_snapshots
  for select to anon, authenticated using (true);

drop policy if exists meta_public_read on public.meta;
create policy meta_public_read on public.meta
  for select to anon, authenticated using (true);

-- Private rows: owner-only for every operation.
drop policy if exists watches_owner on public.watches;
create policy watches_owner on public.watches
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists alert_rules_owner on public.alert_rules;
create policy alert_rules_owner on public.alert_rules
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists preferences_owner on public.preferences;
create policy preferences_owner on public.preferences
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists alert_reads_owner on public.alert_reads;
create policy alert_reads_owner on public.alert_reads
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists saved_reports_owner on public.saved_reports;
create policy saved_reports_owner on public.saved_reports
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Belt and braces: no direct writes for anon/authenticated on
-- public tables even if a policy is added later by mistake.
revoke insert, update, delete on public.launches from anon, authenticated;
revoke insert, update, delete on public.launch_snapshots from anon, authenticated;
revoke insert, update, delete on public.meta from anon, authenticated;

-- ---------------------------------------------------------------- publish RPC
-- Atomic hourly publish called by the GitHub Actions refresh with
-- the service-role key. Payload:
--   { "launches": [row, ...], "snapshots": [row, ...],
--     "meta": {"fetchedAt": "...", ...}, "bucket": 123 }
-- Rows use the snake_case column names above.

create or replace function public.publish_snapshot(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  bucket bigint := (payload ->> 'bucket')::bigint;
  published integer;
begin
  if bucket is null then
    raise exception 'publish_snapshot: bucket required';
  end if;

  -- Upsert the new board, then drop launches that left the feed.
  insert into public.launches
  select * from jsonb_populate_recordset(null::public.launches, payload -> 'launches')
  on conflict (address) do update set
    name = excluded.name, ticker = excluded.ticker,
    description = excluded.description, twitter = excluded.twitter,
    website = excluded.website, telegram = excluded.telegram,
    quote_asset = excluded.quote_asset, rail = excluded.rail,
    creator = excluded.creator, launch_id = excluded.launch_id,
    launched_at = excluded.launched_at, market_cap = excluded.market_cap,
    liquidity = excluded.liquidity,
    reported_liquidity = excluded.reported_liquidity,
    liquidity_unstable = excluded.liquidity_unstable,
    floor_value = excluded.floor_value, price_eth = excluded.price_eth,
    volume24h = excluded.volume24h, volume1h = excluded.volume1h,
    trades24h = excluded.trades24h, change24h = excluded.change24h,
    change1h = excluded.change1h, drawdown6h = excluded.drawdown6h,
    hook_tax_bps = excluded.hook_tax_bps, hooks = excluded.hooks,
    score = excluded.score, band = excluded.band,
    breakdown = excluded.breakdown, flags = excluded.flags,
    creator_launches = excluded.creator_launches,
    fetched_at = excluded.fetched_at, factory = excluded.factory,
    pool_id = excluded.pool_id, market_count = excluded.market_count,
    markets = excluded.markets, modules = excluded.modules,
    evolve = excluded.evolve, evolve_fee_bps = excluded.evolve_fee_bps,
    evolve_dao = excluded.evolve_dao,
    effective_fee_bps = excluded.effective_fee_bps,
    gated_buy = excluded.gated_buy, velocity_fee = excluded.velocity_fee,
    coverage = excluded.coverage, unknowns = excluded.unknowns,
    scoring_version = excluded.scoring_version,
    image_cid = excluded.image_cid;

  delete from public.launches
  where address not in (
    select (row ->> 'address') from jsonb_array_elements(payload -> 'launches') as row
  );
  published := jsonb_array_length(payload -> 'launches');

  -- Hourly snapshots: replace this bucket, prune past 14 days.
  delete from public.launch_snapshots where hour_bucket = bucket;
  insert into public.launch_snapshots
  select * from jsonb_populate_recordset(null::public.launch_snapshots, payload -> 'snapshots')
  on conflict (address, hour_bucket) do update set
    captured_at = excluded.captured_at, score = excluded.score,
    band = excluded.band, market_cap = excluded.market_cap,
    liquidity = excluded.liquidity, volume24h = excluded.volume24h,
    trades24h = excluded.trades24h,
    effective_fee_bps = excluded.effective_fee_bps,
    coverage = excluded.coverage, hooks = excluded.hooks,
    evolve = excluded.evolve, gated_buy = excluded.gated_buy,
    velocity_fee = excluded.velocity_fee,
    name = excluded.name, ticker = excluded.ticker, creator = excluded.creator;
  delete from public.launch_snapshots
  where hour_bucket < bucket - 24 * 14 + 1;

  insert into public.meta (key, value)
  select key, value from jsonb_each_text(payload -> 'meta')
  on conflict (key) do update set value = excluded.value;

  return jsonb_build_object('published', published, 'bucket', bucket);
end;
$$;

revoke all on function public.publish_snapshot(jsonb) from public, anon, authenticated;
grant execute on function public.publish_snapshot(jsonb) to service_role;

-- ---------------------------------------------------------------- read RPCs

create or replace function public.board_stats()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'pools', (select count(*) from public.launches),
    'volume24h', (select coalesce(sum(volume24h), 0) from public.launches),
    'trades24h', (select coalesce(sum(trades24h), 0) from public.launches),
    'new24h', (select count(*) from public.launches
               where launched_at > extract(epoch from now())::bigint - 86400),
    'bandCounts', (
      select jsonb_build_object(
        'lower', count(*) filter (where band = 'lower'),
        'caution', count(*) filter (where band = 'caution'),
        'high', count(*) filter (where band = 'high'),
        'extreme', count(*) filter (where band = 'extreme'))
      from public.launches),
    'coverageCounts', (
      select jsonb_build_object(
        'complete', count(*) filter (where coverage = 'complete'),
        'partial', count(*) filter (where coverage = 'partial'),
        'insufficient', count(*) filter (where coverage = 'insufficient'))
      from public.launches),
    'creators', coalesce((
      select jsonb_agg(row_to_json(c)::jsonb order by c.launches desc, c.creator)
      from (
        select creator,
               count(*)::integer as launches,
               coalesce(sum(volume24h), 0) as "volume24h",
               (array_agg(ticker order by volume24h desc))[1] as "topTicker",
               round(avg(score))::integer as "avgScore"
        from public.launches
        where creator <> ''
        group by creator
        having count(*) >= 4
        order by count(*) desc, creator
        limit 8
      ) c
    ), '[]'::jsonb)
  );
$$;

grant execute on function public.board_stats() to anon, authenticated, service_role;

create or replace function public.health_summary()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'launchesTracked', (select count(*) from public.launches),
    'coverage', (
      select jsonb_build_object(
        'complete', count(*) filter (where coverage = 'complete'),
        'partial', count(*) filter (where coverage = 'partial'),
        'insufficient', count(*) filter (where coverage = 'insufficient'))
      from public.launches),
    'buckets', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'bucket', hour_bucket, 'count', n, 'capturedAt', last)
        order by hour_bucket)
      from (
        select hour_bucket, count(*)::integer as n,
               max(captured_at) as last
        from public.launch_snapshots
        group by hour_bucket
      ) b
    ), '[]'::jsonb)
  );
$$;

grant execute on function public.health_summary() to anon, authenticated, service_role;

-- PostgREST table privileges (RLS still applies to anon/authenticated).
grant select on public.launches, public.launch_snapshots, public.meta to anon, authenticated;
grant select, insert, update, delete on public.launches, public.launch_snapshots, public.meta,
  public.watches, public.alert_rules, public.preferences, public.alert_reads, public.saved_reports
  to service_role;
grant select, insert, update, delete on public.watches, public.alert_rules, public.preferences,
  public.alert_reads, public.saved_reports to authenticated;
