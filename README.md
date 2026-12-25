# InkSentinel — domain deployment (inksentinel.xyz)

Free-tier deployment package for InkSentinel, the Hookit launch
scanner for Ink chain. This is the same product as the Muse Space
(same client, same published scoring weights, same liquidity
oscillation guard), re-hosted on infrastructure you own:

| Piece | Service | Free tier role |
|---|---|---|
| Static client + `/actions` API | Cloudflare Pages + Pages Functions | Hosting, custom domain, SSL |
| Database + accounts | Supabase Postgres + Supabase Auth | Launches, snapshots, RLS, email/password users |
| Hourly data refresh | GitHub Actions (`7 * * * *`) | Fetches Hookit, scores, publishes atomically |

No paid services. **No token, no payments, no wallet** — nothing in
this package can move funds or ask for a signature.

## How it works

- The browser only ever talks to `inksentinel.xyz`. It never
  receives Supabase keys. Sign-in returns a Supabase Auth access
  token, stored in `localStorage`; the Pages Function verifies it
  server-side on every private action.
- Public scanner data (`launches`, `launch_snapshots`, `meta`) is
  readable by anyone; writes are service-role only. Private rows
  (watchlist, notes, alert rules, preferences, read state, saved
  reports) are owner-only under Row Level Security
  (`auth.uid() = user_id`), and handlers also filter by the verified
  user id — RLS is the second wall, not the only one.
- The hourly GitHub Actions job validates the Hookit feed, applies
  publish guards (a shrunk/zeroed/coverage-collapsed feed never
  replaces the last good snapshot), scores with the published
  weights, applies the liquidity-oscillation guard (an unverified
  liquidity level never improves a score; the last stable level is
  scored/displayed and the reported figure is kept as evidence),
  then publishes atomically through the `publish_snapshot` RPC.
- Scoring weights and guard logic live in `shared/` and are shared
  verbatim with the Muse Space. Changing them changes the
  published methodology — don't, without updating the methodology
  page to match.

## Layout

```
src/            React client (hash routing; no SPA rewrite needed)
functions/      Cloudflare Pages Functions: POST /actions
shared/         Scoring, monitor/alert derivation, logos, age (+ tests)
scripts/        Hourly refresh (refresh.ts) + pure logic (refresh-lib.ts)
supabase/       SQL migration: tables, RLS policies, RPCs
tests/          Package tests + feed fixture
.github/        Hourly refresh workflow + CI
```

## Local development

```sh
bun install
bun test            # shared + package tests
bun run typecheck
bun run build       # -> dist/
bun scripts/refresh.ts --dry-run --fixture tests/fixtures/feed.json
```

`bun run dev` serves the client only; `/actions` needs Pages
Functions (`bunx wrangler pages dev dist` with a local `.dev.vars`
holding the Supabase values — never commit it; see `.gitignore`).

## Deploying

See **DEPLOY.md** for the full first-deploy sequence (Supabase →
GitHub → Cloudflare Pages → DNS for inksentinel.xyz) and the
verification checklist. See **ROLLBACK.md** before you need it.

## Data note

This package starts with an empty database and fills it from the
first refresh run. It does not migrate private data (watchlists,
notes, reports) out of the Muse Space; the Space and its data are
untouched by anything in this package.
