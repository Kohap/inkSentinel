-- 013: (hour_bucket, address) index for launch_snapshots.
-- Sir runs this in the Supabase SQL editor; not auto-applied.
-- Idempotent. Supports per-bucket history reads ordered by address
-- and any hour_bucket range read ordered by hour_bucket,address
-- without re-sorting the matched set per page (the 2026-12-30
-- refresh stall). Safe to run while the site is live; on this
-- table size it takes seconds.
create index if not exists launch_snapshots_bucket_address_idx
  on public.launch_snapshots (hour_bucket, address);
