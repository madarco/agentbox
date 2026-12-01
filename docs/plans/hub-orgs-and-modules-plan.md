# Hub: users, orgs and teams, MFA, an oRPC contract, and module folders (plan)

**Status:** done. Phases 0 to 5 merged into `nightly` with #593 (#574 to #588, #590 to #592). Written
2026-12-01; the text below is the plan as it was accepted, so "What exists today" describes the hub
before it.

**Differs from the plan**

- The dashboard `page.tsx` files stay under `app/(dashboard)/`, as 3 to 11 line files that load the
  domain's page component. They share that group's layout.
- The SQLite stores (`lib/*-sqlite.ts`: history, perf, devices, benchmarks) stayed in the flat `lib/`.
- `app/(domain)/lib/openapi.ts` describes by hand the routes that stay plain handlers (streams, byte
  downloads, uploads), 672 lines in 5 files.

**Open**

- `lib/session-gate.ts` still lets page routes post non-JSON bodies, for server actions that no longer
  exist.
- Not filtered by a box's organization: workspace timeline live rows, tasks' and managers' box ids,
  skill status. Host-reach routing and `?project=` on legacy usage rows cross organizations too. All of
  it needs a second organization on one hub.
- `CreateBoxRequest` and `BoxRecord` gained an optional `tenant`: republish the provider SDK.
- The tray keeps hand-written models instead of ones generated from `/api/v1/openapi.json`.
- Not tested live: passkeys, device approval, an owner owing a second factor, account switching on a
  box, bot backup and restore from the UI.

The hub takes four things from the ControlClaw console:

1. Users, organizations and teams, with TOTP and passkeys, on better-auth.
2. Drizzle for the auth schema, and an organization and team column on every hub table.
3. One API contract (oRPC) that serves the REST API, the web UI and the CLI.
4. A folder per domain, `app/(domain)/` with `components/`, `lib/` and `api/`.

Paths are under `apps/hub` unless noted.

## Decisions

The owner made these on 2026-12-01.

- **A hub is one tenant.** Day 0 has one organization. The columns exist so a later split into a
  managing SaaS and a hub VM needs no data migration.
- **Scope what is in a database.** Every table gets `organization_id` and `team_id`.
- **Files stay hub-wide.** `~/.agentbox` (box and project state, `accounts.json`, agent credentials,
  provider credentials, `config.yaml`, checkpoints, clones) belongs to the machine. Nothing scopes it.
- **REST stays.** `/api/v1` keeps its URLs, its error envelope and its status codes. The CLI, the
  tray and the IDE depend on them.
- **No UI-only calls.** Every procedure is in the contract and reachable over REST. A private one is
  an exception that the contract marks.

Two more that I recommend, open to change:

- **Opaque text ids for organizations and teams.** A managing SaaS can later give a hub its own
  organization id, and the hub rewrites its rows once.
- **A team is a label on day 0.** Rows carry `team_id` and the UI can filter on it. Access checks
  stop at the organization until a second team exists and someone decides who sees a device's box.

## What exists today

- **Auth.** `lib/auth.ts`: better-auth 1.6 on the built-in Kysely adapter, handed the raw driver
  (`node:sqlite` on hetzner, `pg` on vercel). Email and password only. Sign-up is off. One admin comes
  from `AGENTBOX_HUB_ADMIN_EMAIL` and `AGENTBOX_HUB_ADMIN_PASSWORD`. `getMigrations().runMigrations()`
  creates the tables at boot.
- **Profiles.** `lib/auth-config.ts`: `localhost` (token cookie, no users), `hetzner` (password,
  SQLite, plain http by default), `vercel` (password, Postgres).
- **Gate.** `proxy.ts` (314 lines) decides every request and stamps `x-agentbox-actor`:
  `session`, `device:<id>`, `api-key`, `hub-token`, `open`. `lib/request-actor.ts` reads it.
- **Tables.** 29, none with a user or organization column.
  - Relay store, both dialects, `packages/relay/src/store/schema.ts`: `boxes`, `box_status`,
    `events`, `prompts`, `create_jobs`, `activity_events`, `activity_meta`. The `Store` interface
    (`store.ts`) takes no tenant argument.
  - Hub SQLite files, `lib/*-sqlite.ts`: `devices`, 13 `history_*`, 4 `perf_*`, 4 `bench_lab_*`.
  - DDL is literal `CREATE TABLE IF NOT EXISTS`, because a drizzle-kit migrations folder does not
    survive the standalone bundle.
- **API.** `lib/hub-backend.ts` (4,384 lines) implements `HubBackend`
  (`lib/boxes/backend-types.ts`, 1,822 lines). 165 `route.ts` files under
  `app/(dashboard)/api/v1` parse and call it. `api/v1/lib/validate.ts` is 2,399 lines of hand-written
  guards. `api/v1/lib/openapi.ts` is 9,721 lines written by hand. `test/openapi-coverage.test.ts`
  checks that each route is listed, not that the shapes match.
- **Clients.** About 20 UI files call `/api/v1` with plain `fetch`, plus server actions in
  `lib/boxes/actions.ts`. The CLI has its own client code. No types are shared.
- **Folders.** Two route groups, `(auth)` and `(dashboard)`. Logic is in a flat `lib/` and
  `lib/backend/` (about 60 files).

## Target shape

```
app/
  (auth)/        signin, two-factor, invite; api/auth/[...all]
  (iam)/         orgs, members, teams, 2FA and passkey settings; components/ lib/
  (user)/        profile, settings pages
  (boxes)/       pages; components/; lib/ (backend, schema, contract); api/v1/boxes/...
  (projects)/  (approvals)/  (usage)/  (benchmarks)/  (skills)/
  (devices)/  (subscriptions)/  (history)/  (system)/
  api/rpc/[[...rest]]/route.ts
lib/
  auth.ts  auth.client.ts  permissions.ts  page-guard.ts
  db/        index.ts, schema/ (auth in both dialects), ddl
  orpc.ts    base procedures and the actor, org and team context
packages/hub-api/   the contract: zod schemas and routes, no other imports
```

URLs do not change. Route groups do not appear in paths.

## Phases

### Phase 0: proof on one domain (devices)

Devices is small and has the awkward cases: public endpoints, a Bearer caller, the RFC 8628 error
codes.

- Add `packages/hub-api` with zod and `@orpc/contract`. Write the devices contract with
  `.route({ method, path })` matching today's URLs.
- Serve it twice: the OpenAPI handler at `/api/v1/devices/*`, the RPC handler at `/api/rpc`.
- Map oRPC errors to `{ error: { code, message, details } }` with the `STATUS_HINT` statuses in
  `api/v1/lib/envelope.ts`.
- Generate the OpenAPI fragment and diff it against the devices part of `openapi.ts`.
- Call it from one UI file with the typed client, and from the CLI's device enrollment.

Done when the existing device tests pass unchanged and an old CLI build enrolls against the new
routes. If the envelope or the path patterns cannot be matched, stop here and keep the hand-written
routes. The other phases do not depend on oRPC except where noted.

### Phase 1: auth and schema

- better-auth 1.7 with the Drizzle adapter. Plugins: `organization` with teams, `twoFactor`,
  `passkey`. No magic link, the hub sends no email.
- Auth schema in `lib/db/schema/auth.ts`, written for both dialects the way the relay schema is.
  Boot-time DDL stays literal SQL next to it. Check first whether `getMigrations` can keep creating
  the plugin tables while Drizzle only queries them, which would save the second dialect by hand.
- `ensureAuthReady` makes one default organization and one default team, and makes the env admin
  their owner. It stays idempotent and still never rotates a password.
- Passkeys need https. Offer them on vercel, and on hetzner only when `BETTER_AUTH_URL` is https.
- `localhost` keeps the token gate and has no users. It acts as the default organization.

Done when an existing hetzner hub and an existing vercel hub boot on the new code, keep their admin
and their sessions, and show one organization.

### Phase 2: the `(iam)` and `(user)` modules

Port from ControlClaw, with its SaaS hooks removed (signup funnel, suspension, MCP OAuth, the human
check, billing):

- `lib/permissions.ts` (owner, admin, member), `lib/page-guard.ts`, `getSession()` returning
  `organizationId`, `memberRole`, `teamIds`.
- `(iam)`: `OrgSwitcher`, `OrganizationSettings`, `SecuritySettings`, `TwoFactorEnrollDialog`,
  `BackupCodesPanel`, and the members, organizations and two-factor procedures.
- `(user)`: profile, members, teams, invitations pages under Settings.
- `(auth)`: the two-factor step after sign-in, and `invite/[id]`.

Sign-up stays off. An invitation is a link the inviter copies, since there is no mail sender. The
slots the redesign backlog left for multi-user (`docs/hub-redesign-backlog.md`, "Waits for
multi-user") are filled here: the sidebar switcher, the Team group, My profile.

Done when a second user accepts an invite link, enrolls TOTP, signs in with it, and an admin
removes them.

### Phase 3: organization and team on every request

- `proxy.ts` resolves the organization and team for each actor and stamps them next to the actor
  header. A session uses its active organization. A device and an API key get an organization at
  creation (the default one for existing rows). `hub-token` and `open` use the default.
- `lib/orpc.ts` reads them into the procedure context. Routes not yet on oRPC use one
  `requireOrg(req)` helper.
- Role checks: member reads, admin and owner write, owner manages members and devices.
  `canApproveDevices` and its siblings in `lib/request-actor.ts` move onto `lib/permissions.ts`.

Done when every `/api/v1` request has an organization in context and a member role cannot run a
write.

### Phase 4: columns, contract and folders, one domain at a time

Each domain is touched once and gets all three changes in one PR:

1. `organization_id` (not null) and `team_id` (nullable) on its tables, both dialects, with a
   backfill to the default organization. Writes stamp them, reads filter by organization.
2. Its routes become contract procedures in `packages/hub-api`. Its guards leave `validate.ts` and
   its section leaves `openapi.ts`.
3. Its pages, components and `lib/backend/*` files move to `app/(domain)/`. Its part of
   `hub-backend.ts` moves to `app/(domain)/lib/`.

Order, smallest risk first: devices (done in phase 0), approvals, skills, subscriptions and
accounts, usage and history, benchmarks and perf, projects, boxes last.

The relay store is shared with the relay daemon and the box daemons, so its change is separate and
goes before boxes: `Store` methods take a scope argument with a default, the relay passes the
default organization, and the hub passes the request's.

Until the last domain moves, a test compares the generated OpenAPI document with the hand-written
one for every converted route. After it, `validate.ts` and `openapi.ts` are deleted and
`/api/v1/openapi.json` serves the generated document.

Streams and byte downloads stay plain route handlers: `/api/events`, `/api/jobs/*`, tarballs,
custody bytes. They read the organization through `requireOrg`.

Done when no file imports `validate.ts` or the hand-written `openapi.ts`, every table has both
columns, and `lib/backend/` is empty.

### Phase 5: clients

- UI: replace the plain `fetch` calls and the server actions in `lib/boxes/actions.ts` with the
  typed oRPC client. Forms use the contract's zod schemas.
- CLI and tray: import `packages/hub-api` and call REST through a typed client built from the
  contract. Old CLI builds keep working because the URLs and the envelope did not change.
- MCP: derive tool input schemas from the contract where a tool wraps a procedure.

## Not in this plan

- Scoping `~/.agentbox` per organization, or more than one organization per hub.
- The managing SaaS and the split from the hub VM.
- Billing, email, social sign-in, magic links.
- Enforcing teams as an access boundary.

## Risks

- **oRPC and the existing REST behaviour.** Not tried against the hub's path patterns or error
  envelope. Phase 0 exists to find out before 165 routes depend on it.
- **Two dialects.** Each schema change is written twice and tested twice. The backfill on SQLite
  rewrites tables that can be large (`history_*`); measure it on a real hub's `history.db` first.
- **The standalone bundle.** `validate.ts` avoids importing `@agentbox/*` into the Next bundle.
  `packages/hub-api` must import zod and oRPC's contract package only.
- **Old clients.** A CLI or tray older than the hub must keep working through phase 4. Run the
  previous release's CLI against each converted domain.
- **`hub-backend.ts`.** Splitting 4,384 lines by domain will find shared helpers that belong to no
  domain. They go in `lib/`, not in a new catch-all.

## Size

In agent hours: phase 0 half a day, phases 1 to 3 a day, phase 4 two to three days, phase 5 half a
day. Phase 4 can run as parallel boxes once the relay store change has landed, one domain per box,
since domains touch different files apart from `validate.ts` and `openapi.ts`.
