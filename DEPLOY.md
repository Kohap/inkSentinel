# Deploying InkSentinel to inksentinel.xyz (free tiers)

Order matters: **Supabase → GitHub → Cloudflare Pages → DNS**.
Total cost: $0 on free tiers (domain already owned). Nothing here
touches the Muse Space or its data.

## 1. Supabase (database + auth)

1. Create a free project at supabase.com. Pick a region near your
   users; save the database password somewhere safe (you will not
   need it for this package, but you cannot recover it later).
2. Open **SQL Editor**, paste the whole of
   `supabase/migrations/202612250001_inksentinel.sql`, and run it.
   It creates the tables, enables Row Level Security on all of
   them, adds owner-only policies for private tables, and installs
   the `publish_snapshot` (service-role only), `board_stats` and
   `health_summary` RPCs. It is safe to run once on a fresh project;
   do not re-run it over live user data without reading ROLLBACK.md.
3. **Authentication → Providers → Email**: keep email/password
   enabled. Decide on **Confirm email**:
   - On (recommended): sign-up sends a confirmation email; the app
     tells the user to confirm, then sign in. Password reset emails
     also work through Supabase Auth.
   - Off: sign-up signs the user in immediately, but anyone can
     register any email address. The app handles both.
4. **Authentication → URL Configuration**: set Site URL to
   `https://inksentinel.xyz` so confirmation/reset links land on
   the domain.
5. **Project Settings → API**: copy three values for later steps:
   - Project URL → `SUPABASE_URL`
   - `anon` public key → `SUPABASE_ANON_KEY`
   - `service_role` key → `SUPABASE_SERVICE_ROLE_KEY`
     **This key bypasses RLS. It goes only into Cloudflare Pages
     secrets and GitHub Actions secrets. Never into the browser,
     never into git, never prefixed with `VITE_`.**

Free-tier note: a Supabase free project pauses after ~1 week with
no activity. The hourly refresh counts as activity, so once the
workflow runs it stays awake.

## 2. GitHub (hourly refresh)

1. Push this package to a GitHub repo (public = unlimited free
   Actions minutes; private also fits comfortably at one short job
   per hour).
2. **Settings → Secrets and variables → Actions**:
   - Variable `SUPABASE_URL` = your project URL.
   - Secret `SUPABASE_SERVICE_ROLE_KEY` = the service-role key.
3. **Actions → Hourly Hookit refresh → Run workflow** once, by
   hand. It fetches Hookit, validates/scores/guards, and publishes
   the first snapshot. Confirm it goes green and prints a
   `published` count. After that it runs hourly at minute 7
   (GitHub schedules can drift under load; the site labels
   snapshot age honestly and publish guards keep the last good
   snapshot on any failure).
4. Optional, for the in-app Refresh button: create a fine-grained
   personal access token with **Actions: write** on this repo only,
   and set it as a Cloudflare secret in step 3
   (`GITHUB_REFRESH_TOKEN`, plus `GITHUB_REPO=owner/repo`). Without
   it, manual refresh is read-only and says so — data still updates
   hourly.

## 3. Cloudflare Pages (site + API)

Either connect the repo (auto-deploy on push) or deploy manually.

**Git-connected (recommended):** Cloudflare dashboard → Workers &
Pages → Create → Pages → Connect to Git → pick the repo.
Build settings: framework preset **None**, build command
`bun run build` (or `npm run build`), build output directory
`dist`. Pages Functions in `functions/` are picked up
automatically; no extra config.

**Manual:** `bun install && bun run build && bunx wrangler pages deploy dist --project-name inksentinel`

Then **Pages → inksentinel → Settings → Variables and secrets**
(production environment):

| Name | Type | Value |
|---|---|---|
| `SUPABASE_URL` | Variable | `https://YOUR-PROJECT-REF.supabase.co` |
| `SUPABASE_ANON_KEY` | Secret | anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | Secret | service-role key |
| `GITHUB_REFRESH_TOKEN` | Secret | optional, see step 2.4 |
| `GITHUB_REPO` | Variable | optional, `owner/repo` |

Redeploy after adding secrets so Functions pick them up. Security
headers and CSP ship in `public/_headers`; `/actions` is
same-origin only (no CORS), so other sites cannot call it from a
browser.

## 4. DNS for inksentinel.xyz

In **Pages → inksentinel → Custom domains**, add both
`inksentinel.xyz` and `www.inksentinel.xyz`.

- If the domain's DNS is already on Cloudflare, the records are
  created for you (apex uses CNAME flattening). SSL is automatic.
- If DNS is elsewhere, either move the nameservers to Cloudflare
  (simplest; free) or add at your registrar: an ALIAS/ANAME (or
  flattened CNAME) for the apex and a CNAME for `www`, both
  pointing at `inksentinel.pages.dev`. Plain apex CNAMEs are not
  valid DNS — use ALIAS/ANAME/flattening if offered, otherwise move
  nameservers.
- Redirect `www` → apex: Cloudflare dashboard → the domain →
  Rules → Redirect Rules → hostname equals `www.inksentinel.xyz`
  → dynamic redirect to `https://inksentinel.xyz${uri.path}`,
  301. (Skip if you prefer `www` canonical — then flip the
  canonical/`og:url` in `index.html` to match.)

## 5. Verification checklist

- [ ] `https://inksentinel.xyz` loads with real board data and a
      fresh snapshot time (not an empty board).
- [ ] A launch detail opens: score breakdown, timeline, events;
      a liquidity-unstable launch (if any) shows the reported
      figure flagged unverified with the stable level scored.
- [ ] Markdown report copies/downloads and matches the detail.
- [ ] Sign up with a fresh email (confirm if enabled), sign in,
      star a launch, add a note, set an alert rule, save a report.
- [ ] Second account sees none of the first account's watchlist,
      notes, rules or reports; signed-out scanner stays read-only.
- [ ] Status/health page shows the hourly cadence and latest
      snapshot; hook monitor compares the last two buckets.
- [ ] Browser dev tools → Network: no Supabase URL or keys in any
      request; only same-origin `/actions` calls.
- [ ] Response headers include the CSP from `public/_headers`.
- [ ] GitHub Actions shows the hourly workflow succeeding.

## Environment reference

See `.env.example` — placeholders only. Real values live in
Cloudflare Pages secrets and GitHub Actions secrets/variables.
There are no other credentials in this package, and no token,
payment or wallet configuration of any kind.
