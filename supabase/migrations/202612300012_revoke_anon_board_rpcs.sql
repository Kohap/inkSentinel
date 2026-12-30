-- InkSentinel reaudit4 (2026-12-30): board_stats() and
-- health_summary() (migration 001) aggregate the whole board /
-- snapshot history and were granted to anon and authenticated, so
-- anyone holding the public anon key could invoke them directly
-- through PostgREST, bypassing the Pages Functions rate limits and
-- caches. Revoke direct execution; the handlers already call both
-- RPCs with the service_role key server-side, so no app change is
-- needed and no user-facing behavior changes.
--
-- OWNER ACTION REQUIRED: the owner runs this file manually in the
-- Supabase SQL editor. It is NOT auto-applied by this commit, by a
-- deploy, or by any workflow. Until it is run, the anon/authenticated
-- grants from migration 001 remain in effect. Handlers already use
-- service_role, so running it does not break the live site.
--
-- Function signatures match migration 001 exactly:
--   public.board_stats()      (no arguments, returns jsonb)
--   public.health_summary()   (no arguments, returns jsonb)

revoke execute on function public.board_stats()
  from public, anon, authenticated;
revoke execute on function public.health_summary()
  from public, anon, authenticated;

grant execute on function public.board_stats() to service_role;
grant execute on function public.health_summary() to service_role;
