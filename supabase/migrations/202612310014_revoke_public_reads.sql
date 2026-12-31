-- 014: revoke public direct reads (48h stabilization, 2026-12-31).
-- DO NOT RUN without Sir's explicit approval. Authored only.
--
-- Why: migration 001/003 granted anon/authenticated SELECT with
-- public-read policies on meta, launches, launch_snapshots and
-- chain_events. meta now holds the launch record, append-only
-- admin audit snapshots and manual-refresh audit records; the
-- other tables allow direct PostgREST scans that bypass Pages
-- rate limits and caches (free-tier cost/DoS exposure).
-- All server access (Pages Functions, refresh, indexer) uses
-- service_role, which bypasses RLS and keeps its grants, so
-- revoking anon/authenticated breaks no server path. The browser
-- never talks to Supabase directly.
--
-- Verification after running: rerun the grants audit Block A
-- (anon/authenticated must show no rows for these four tables),
-- then confirm https://inksentinel.xyz board, token page and
-- /status still load.
-- Rollback (reopens the exposure, only if something breaks):
--   grant select on public.meta, public.launches,
--     public.launch_snapshots, public.chain_events
--     to anon, authenticated;
--   and recreate the four *_public_read policies from 001/003.

revoke all on public.meta from anon, authenticated;
revoke all on public.launches from anon, authenticated;
revoke all on public.launch_snapshots from anon, authenticated;
revoke all on public.chain_events from anon, authenticated;

drop policy if exists meta_public_read on public.meta;
drop policy if exists launches_public_read on public.launches;
drop policy if exists snapshots_public_read on public.launch_snapshots;
drop policy if exists chain_events_public_read on public.chain_events;
