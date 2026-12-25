# Rollback

Every layer rolls back independently. The Muse Space is never
affected by anything here.

## Bad site deploy (client or Functions)

Cloudflare dashboard → Pages → inksentinel → Deployments → pick
the last good deployment → **Rollback to this deployment**. This
is instant and does not touch data. If you deploy from git,
reverting the commit and pushing also works.

## Bad data snapshot

Usually unnecessary: publish guards refuse a shrunk, zeroed or
coverage-collapsed feed and keep the last good snapshot, and the
next hourly run replaces a merely-stale board. If a bad snapshot
did publish, the fastest fix is **Actions → Hourly Hookit refresh
→ Run workflow** once Hookit is healthy again. Snapshots are
retained 14 days, so timelines/alerts self-heal as good buckets
accumulate.

## Refresh misbehaving

GitHub → Actions → Hourly Hookit refresh → **⋯ → Disable
workflow**. The site keeps serving the last published snapshot and
labels its age honestly (delayed → stale). Re-enable when fixed.
Nothing else depends on the workflow.

## DNS / domain

Remove the custom domains in Pages → inksentinel → Custom
domains, and delete or repoint the apex/`www` records. The site
remains reachable at `inksentinel.pages.dev` for debugging. To
return visitors to the Muse Space, point them at the Space share
link; no data migration is involved either way.

## Supabase

- **Do not drop tables to "start over"** once real users exist:
  private tables hold watchlists, notes, rules and saved reports,
  and `auth.users` holds the accounts. Export first (Table Editor
  → Export, or `pg_dump` with the database password) if you ever
  must rebuild.
- Re-running the migration SQL over a live project is not a
  rollback path; write a new forward migration instead.
- If the **service-role key** is ever exposed (committed, pasted,
  logged): Supabase → Project Settings → API → reset it, then
  update the Cloudflare Pages secret and the GitHub Actions secret.
  The old key stops working immediately; expect refresh/API errors
  until both secrets are updated. Same procedure for the anon key
  (lower risk: it is RLS-bound and not shipped to browsers here).
- If the **GitHub refresh token** leaks: revoke it in GitHub →
  Settings → Developer settings; manual refresh falls back to
  read-only, hourly refresh is unaffected.

## Full retreat

Disable the workflow, remove the custom domains, and (only after
exporting anything you want to keep) delete the Supabase project
and the Pages project. Total cost of having tried: $0. The Muse
Space, its data, and the domain registration are untouched.
