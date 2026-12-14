# apps/web — marketing site + docs

The public site for AgentBox: the marketing landing page **and** the Fumadocs
documentation. Deployed on Vercel as a single Next.js app.

## What it is

- A **Next.js 16 App Router** app (`@agentbox/web`), pnpm workspace member.
- **Docs** are authored as `.md` files under `content/docs/` and rendered by
  **Fumadocs** (`fumadocs-ui` / `fumadocs-core` / `fumadocs-mdx`) at `/docs`.
- The **marketing home** is a static page ported from the "Home v8" design,
  served at `public/home.html` at `/` (see rewrites below). It keeps its inline
  `<style>` and inline `<script>` (the hero figure, the box tabs, the pixel
  sprites) — that's why it stays a static document instead of being ported to
  React. **Don't edit `home.html` by hand**: the design source is the sibling
  `../agentbox-design` folder (`AgentBox Home v8.html` + `home-v8.css`/`.js`,
  `pixels-v7.js`, `game-v7.*` (the hero mini game), `feature-widgets.*`), and `node scripts/port-home.mjs` writes
  `home.html`, `public/hub-demo/`, `public/assets/` and `public/SKILL.md` from it. The
  canonical/social `<head>` tags live in that script.
- `public/SKILL.md` (served at `agent-box.sh/SKILL.md`) is the install skill the
  home's Prompt tab hands to an agent; edit it in the design folder, not here.
- The home's hub section frames **`public/hub-demo/`**, the hub prototype
  (`hub-embed-v8.html`) compiled to static files by the same script. Sample data
  only; its GitHub links all point at this repo.
- Theme matches the AgentBox Docs design mockup (`AgentBox Docs.html`, kept in
  this folder as a non-served reference): light, green accent `#128a4f`, with a
  pixel-art layer (sprites, stepped corners, dashed rules, the page-head scene
  and footer). The docs pages use Geist + Geist Mono with Pixelify Sans for
  labels, set by `app/docs/layout.tsx` only while a docs page is mounted; the
  rest of the site (`/bench`, `/s`) keeps IBM Plex Sans/Mono. The design is
  light only: the docs' dark theme is derived from the site's dark tokens. The
  home uses the same palette with Geist + Pixelify Sans.

## Layout

- `app/` — root layout (`RootProvider` + IBM Plex fonts), `app/docs/**` (docs
  shell with its own fonts + `[[...slug]]` renderer; `app/docs/pixel.css` is
  the pixel layer), `app/api/version` (version JSON endpoint).
- `app/global.css` — imports the Fumadocs preset, then maps the Fumadocs
  `--color-fd-*` variables onto the AgentBox design tokens. Edit theme here.
- `content/docs/` — the docs sources, one folder per sidebar group. The folder
  names are in parentheses (`(get-started)`, `(work)`, …), which Fumadocs leaves
  out of the URL: a page keeps `/docs/<file>` whatever group it is in. Each
  folder's `meta.json` has the group's title and page order; the root
  `meta.json` orders the groups. Only `(get-started)` is open by default.
- `lib/` — `source.ts` (Fumadocs loader), `layout.shared.tsx` (nav/brand/badge),
  `version.ts` (npm-registry fetch + fallback), generated `version-fallback.json`.
- `components/version-badge.tsx` — the version pill (docs nav).
- `components/page-actions.tsx` — the "Copy page" split button in a docs page's
  head. It reads the page as Markdown from `/docs/<slug>.md`, which
  `app/docs-md/[[...slug]]/route.ts` serves.
- `components/figure.tsx` — `<Figure src? caption />`: a docs screenshot/diagram;
  renders a dashed placeholder until a `src` is added.
- `components/pixel/` — the docs pixel art: sprites as data (`sprites.ts`),
  `<Px>`, the page-head scene and footer parade (`px.tsx`), the shimmering
  canvas behind the title (`hero-field.tsx`). Callouts get a pixel icon through
  the `Callout` wrapper in `mdx-components.tsx` (`head` for notes, `key` for
  warnings).
- `public/` — Next public root: `home.html` (the marketing page) + assets
  (`logo.svg`, favicons, `cover.jpg`, …) + generated `schema/` + `screenshots/`
  (docs figure images).
- `app/s/**` + `app/api/share` + `lib/share/` — public usage shares
  (`/s/<id>` with a random 24-character id, `/s/example`, `POST /api/share`,
  `DELETE /api/share/<id>` with the share's delete secret, the OG image in
  `lib/share/og.tsx`), rendered by `@agentbox/usage-view`. Stored in Neon
  Postgres (`DATABASE_URL`, `SHARE_IP_SALT`; schema in `db/schema.mjs`, applied
  once at setup with `pnpm db:migrate`). `proxy.ts` 404s malformed `/s/` paths
  before ISR caches them. Tests:
  `SHARE_TEST_DATABASE_URL=postgres://… pnpm test` against a `postgres:16` container
  (skipped without it). See `docs/usage-dashboard-plan.md` Phase 5.
- `app/bench` + `app/api/bench` + `lib/bench/` — the public sandbox benchmark
  (`/bench`, `POST /api/bench`, `DELETE /api/bench/<submitter>` with the
  submitter's secret). Schema `BenchSubmission` in `@agentbox/usage-view`
  (`bench.ts`); tables `BENCH_DDL` in `db/schema.mjs`, same database as shares
  but its own IP salt, `BENCH_IP_SALT`. **Deploy prerequisites:** set
  `BENCH_IP_SALT` on Vercel (without it `POST`/`DELETE /api/bench` answer 503),
  and run `pnpm db:migrate` before deploying (it creates the bench tables and
  replaces the earlier pre-review shapes; until then `/bench` shows its empty
  state). Rollup cells are keyed by display values (`displayRow` in
  `lib/bench/catalog.ts`) and hold every hub's part, so one address counts as
  one capped hub per cell (`cellData` in `lib/bench/store.ts`). The page is
  rebuilt once a day from closed days only (no on-demand revalidation by a user post, on
  purpose); cells under 3 distinct hubs and addresses per day never leave the
  server (`lib/bench/view.ts`). What it may display is allowlisted in
  `lib/bench/catalog.ts`; the Cost ranking's list prices are in
  `lib/bench/prices.ts` (dated, with sources: update both when providers change).
  The ranking hero is `components/bench-ranking.tsx`.
  Provider pages `/bench/<provider>` (plus `/users` and `/lab` views;
  `app/bench/[provider]`, `components/bench/`, `lib/bench/provider.ts`) read the
  same cached view per source; their capabilities come from `bench-providers.ts`
  in usage-view, whose generated half is written from `PROVIDERS` by
  `pnpm gen:bench-providers` (a config test fails when stale). OG/Twitter images
  per bench route (`lib/bench/og.tsx`), `app/sitemap.ts` and `app/robots.ts`.
  Community plugins with a page (`islo`, `sprites`, `tenki`) are
  `BENCH_PLUGIN_PROVIDERS` in usage-view's `bench.ts`; their facts are kept by
  hand in `PLUGIN_PROVIDERS` (`bench-providers.ts`) from each npm package.
  **Lab runs** (`docs/bench-lab-plan.md` Phase 3): `POST /api/bench/lab` and
  `DELETE /api/bench/lab/<runId>` (`lib/bench/lab.ts`) take our own hub's
  scheduled runs (`BenchLabSubmission`), authorized by `BENCH_LAB_TOKEN` (set it
  on Vercel Production only; `BENCH_LAB_TOKEN_NEXT` is also accepted during a
  rotation; unset means 503). Stored in `bench_lab_runs`, one row per run,
  replaced on a re-post: no submitter, no IP hash, never in `bench_rollup`.
  Pages `/bench` (all), `/bench/users`, `/bench/lab` share `app/bench/bench-page.tsx`;
  `benchView` thresholds user cells before adding lab cells (Phase 4), and a lab
  post rebuilds every page that reads lab data (`/bench`, `/bench/lab`, each
  `/bench/<provider>` and its `/lab` view, and their share images), never a `/users`
  page (`app/api/bench/lab/revalidate.ts`). Tests in
  `test/bench.test.ts` and `test/bench-lab.test.ts`, as for shares. See `docs/sandbox-benchmark-plan.md`
  Phases 5, 6 and 6b.
- `scripts/copy-schema.mjs` — prebuild step (see Build).
- `next.config.mjs` — `createMDX()` + rewrites.
- [`images.md`](./images.md) — **how to (re)capture every docs figure**: the one
  test environment to provision (boxes across docker/hetzner/vercel from
  `examples/express-ready`, with example prompts), the inline render + window-capture
  tooling, and the image catalog ordered by capture phase.

## Rewrites — important

`next.config.mjs` adds these `beforeFiles` rewrites:

- `/` → `/home.html` — serves the static marketing page at the site root.
- `/public/:path*` → `/:path*` — the marketing markup references assets with a
  legacy `/public/` prefix; this maps them to Next's public root, so the HTML
  needs no asset-path edits.
- `/docs.md` and `/docs/:path*.md` → `/docs-md/…` — a docs page as Markdown.

## Version badge

Latest AgentBox version, shown on both home and docs. Source of truth is
`apps/cli/package.json`.

- `lib/version.ts` fetches `registry.npmjs.org/@madarco/agentbox/latest` with
  hourly ISR (`revalidate: 3600`); on failure falls back to
  `lib/version-fallback.json`, snapshotted from `apps/cli/package.json` at build.
- Docs: `<VersionBadge/>` (Server Component) in the nav.
- Home: the static page fetches `/api/version` client-side and fills the pill.

## Build

- `pnpm dev` / `pnpm build` run `scripts/copy-schema.mjs` first (`predev` /
  `prebuild`): copies `agentbox.schema.json` + `user-config.schema.json` into
  `public/schema/`, and writes `lib/version-fallback.json` from the CLI version.
- `scripts/ensure-usage-view.mjs` (also in `predev` / `prebuild`) builds the
  workspace `@agentbox/usage-view` package when its `dist` is missing, which is
  the case on Vercel (it runs only this app's build). Locally turbo's `^build`
  already built it.
- `postinstall` runs `fumadocs-mdx` to generate the `.source` types.

## Deploy (Vercel)

- Next.js is auto-detected; **set the Vercel project Root Directory to
  `apps/web`**. No `vercel.json` needed (the old static one was removed; its
  schema copy now lives in `prebuild`).
- Turbo hides undeclared env vars from a task, so `turbo.json` passes `DATABASE_URL`
  through to `@agentbox/web#build`: without it the build prerenders `/bench` with no
  data, and the page stays empty until it revalidates.

## Conventions

- Theme via the `--color-fd-*` overrides + `--agb-*` tokens in `app/global.css`
  (the pixel layer's own `--agb-px-*` / `--agb-dash` tokens, light and dark,
  are at the top of `app/docs/pixel.css`); reuse the existing tokens, don't
  invent new colors.
- New docs pages: add an `.mdx` to its group folder under `content/docs/` and
  list it in that folder's `meta.json`. Keep a docs page short: it shows what's
  possible and the common way to do it. The full detail (every flag, edge case and
  config key) belongs in the matching page of the `agentbox-info` skill
  (`apps/cli/share/host-skills/agentbox-info/docs/`, listed in the TOC at the end of
  its `SKILL.md`), which is written by hand, not generated from these pages; add a
  page there for a new docs page, then run
  `node scripts/check-plugin-skill-sync.mjs --fix` from the repo root.
  Don't number `##` headings: the theme
  numbers them. Write new pages with the `agentbox-copywriting` skill; the
  existing guides were refined by hand, so move them, don't rewrite them.
- Docs figures: use `<Figure caption="…" />` (placeholder) and fill `src` from
  `public/screenshots/`; capture/recapture per [`images.md`](./images.md).
- No emojis in output unless asked.
