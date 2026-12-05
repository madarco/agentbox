#!/usr/bin/env node
/*
 * The real hub web UI (apps/hub, its own Next build) on made-up data, with no
 * relay, no boxes and no sign-in. It is what `pnpm shoot` points at, and what
 * the CLI's hub-backed commands (`agentbox ls`) can be pointed at too.
 *
 *   pnpm fixture-hub                 # http://127.0.0.1:3126
 *   PORT=3200 pnpm fixture-hub
 *   pnpm fixture-hub --dev           # next dev instead of the built .next (slow first paint)
 *   pnpm fixture-hub --team          # a hub with users, http://127.0.0.1:3127
 *
 * --team is a deployed hub (the hetzner profile: password sign-in, an
 * organization with members, teams and invitations, boxes and subscriptions
 * with owners). It seeds a scratch auth database with the Acme people
 * (scripts/seed-team.mts, HOME .cache/team-home) so the pages' own
 * server-side checks pass, and `pnpm shoot --team` signs in as Maya, the
 * owner. Without it the hub has no users, like a localhost hub.
 *
 * Scenarios (fixtures/scenarios.mjs) are chosen per request, so one running
 * fixture hub serves them all:
 *   - a `fixture-scenario` cookie (what `pnpm shoot --scenario` sets);
 *   - `?scenario=<name>` on any page: sets that cookie and reloads without it,
 *     so the rest of the browsing session stays on that scenario;
 *   - `Authorization: Bearer fixture-scenario-<name>`: the CLI's hub token
 *     (shoot-cli writes it into the scratch HOME);
 *   - none of these: `full`. /scenarios lists them with links.
 *
 * How it works, mirroring apps/hub/server.ts: the dashboard layout reads its
 * state from globalThis.__AGENTBOX_HUB_BACKEND.getData(), so this sets a
 * fixture backend there before Next starts; every /api/v1 request the pages
 * make is answered here from fixtures/api.mjs and never reaches the hub's own
 * routes. A request no fixture answers is logged as "unhandled": add it to
 * fixtures/api.mjs.
 *
 * It needs the hub's production build in apps/hub/.next (`pnpm --filter
 * @agentbox/hub build`, or the build:standalone the CLI uses). It never
 * touches ~/.agentbox: HOME is a scratch folder under catalog/.cache.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hubDir = resolve(root, "../apps/hub");
const dev = process.argv.includes("--dev");
const team = process.argv.includes("--team");
const port = Number(process.env.PORT ?? (team ? 3127 : 3126));
const host = "127.0.0.1";

/* Before anything of the hub's loads: the profile, its auth, a scratch HOME. */
const home = join(root, team ? ".cache/team-home" : ".cache/home");
mkdirSync(join(home, ".agentbox"), { recursive: true });
process.env.HOME = home;
process.env.NEXT_TELEMETRY_DISABLED = "1";
if (team) {
  delete process.env.AGENTBOX_HUB_AUTH;
  /* A plain-http deployed hub: without it better-auth would set __Secure- cookies the gate does not read. */
  process.env.BETTER_AUTH_URL = `http://${host}:${port}`;
  process.env.AGENTBOX_HUB_PROFILE = "hetzner";
  /* Signs the scratch sessions only; nothing outside .cache/team-home knows it. */
  process.env.BETTER_AUTH_SECRET = "acme-fixture-hub-secret-not-a-real-one-0001";
  /* Where the gate's session probe calls back (lib/session-gate.ts). */
  process.env.AGENTBOX_HUB_PORT = String(port);
  const tsx = resolve(root, "../node_modules/.bin/tsx");
  const seeded = spawnSync(tsx, [join(root, "scripts/seed-team.mts")], { cwd: hubDir, env: process.env, stdio: "inherit" });
  if (seeded.status !== 0) throw new Error("seed-team failed");
  /* Next's bundle cannot load node:sqlite itself; like server.ts, open the
     driver here and share it through the global lib/db/index.ts reads. */
  const { DatabaseSync } = await import("node:sqlite");
  const authDbPath = join(home, ".agentbox/hub/auth.db");
  const driver = new DatabaseSync(authDbPath);
  driver.exec("PRAGMA busy_timeout = 5000;");
  globalThis.__agentboxAuthDrivers = new Map([[`sqlite:${authDbPath}`, driver]]);
} else {
  process.env.AGENTBOX_HUB_AUTH = "off";
  process.env.AGENTBOX_HUB_PROFILE = "localhost";
}

const { route, dataFor, SCENARIOS } = await import("../fixtures/api.mjs");

/* The pages call the contract over /api/rpc (oRPC's RPC encoding); the
   fixtures answer its REST twin. Every procedure's REST method and path come
   from the contract itself (packages/hub-api), so an RPC call is answered by
   the same fixture as GET /api/v1/... */
const { hubApiContract } = await import("../../packages/hub-api/dist/index.js");
const RPC = new Map();
(function walk(node, at) {
  const r = node?.["~orpc"]?.route;
  if (r) return void (r.path && RPC.set(at.join("/"), { method: r.method ?? "POST", path: r.path, detailedIn: r.inputStructure === "detailed", detailedOut: r.outputStructure === "detailed" }));
  for (const [k, v] of Object.entries(node ?? {})) if (v && typeof v === "object") walk(v, [...at, k]);
})(hubApiContract, []);

/* An RPC call as its REST request: path params filled from the input, the
   rest of it in the query (GET) or the body. */
function rpcToRest(procedure, raw) {
  const r = RPC.get(procedure);
  if (!r) return null;
  let input = {};
  try {
    input = (raw ? JSON.parse(raw) : {}).json ?? {};
  } catch {}
  const obj = (v) => (typeof v === "object" && v !== null && !Array.isArray(v) ? { ...v } : {});
  /* `detailed`: the input is { params, query, body } rather than one flat object. */
  const rest = r.detailedIn ? obj(input.params) : obj(input);
  const path = r.path.replace(/\{(\w+)\}/g, (_, k) => {
    const v = rest[k];
    delete rest[k];
    return encodeURIComponent(String(v ?? ""));
  });
  const query = new URLSearchParams();
  const q = r.detailedIn ? obj(input.query) : r.method === "GET" ? rest : {};
  for (const [k, v] of Object.entries(q)) if (v != null) query.set(k, String(v));
  const body = r.detailedIn ? input.body : rest;
  return { method: r.method, path: `/api/v1${path}`, query, body: r.method === "GET" ? "" : JSON.stringify(body ?? {}), detailedOut: r.detailedOut };
}

/* The scenario of the request being answered. Next renders a page inside the
   handler call, so getData() below runs in the request's async context. */
const current = new AsyncLocalStorage();
const COOKIE = "fixture-scenario";
function scenarioOf(req, url) {
  const asked = url.searchParams.get("scenario");
  if (asked) return asked;
  const token = /^Bearer fixture-scenario-([\w-]+)$/.exec(req.headers.authorization ?? "");
  if (token) return token[1];
  /* A cookie naming a scenario that no longer exists falls back to full. */
  const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? "");
  return cookie && SCENARIOS[cookie[1]] ? cookie[1] : "full";
}
const scenariosPage = (active) => `<!doctype html><meta charset="utf-8"><title>Fixture scenarios</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:640px;margin:48px auto;padding:0 16px}li{margin:10px 0}b{font-weight:600}</style>
<h1>Fixture scenarios</h1><p>Pick one: the hub pages answer from it until you pick another (a <code>${COOKIE}</code> cookie).</p><ul>${Object.entries(SCENARIOS)
  .map(([name, s]) => `<li><a href="/?scenario=${name}"><b>${name}</b></a>${name === active ? " (current)" : ""}: ${s.about}</li>`)
  .join("")}</ul>`;

const log = (...a) => console.log("[fixture-hub]", ...a);

/* The fixture backend. Only getData is real; anything else the server side
   asks for is logged so a missing piece shows up instead of hanging. */
/* A hub without users has no owners: its rows carry none. */
const ownerless = (state) => ({ ...state, boxes: state.boxes.map(({ ownerUserId, createdByUserId, ...b }) => b) });
const backend = {
  getData: async () => {
    const state = structuredClone(dataFor(current.getStore() ?? "full").hubState);
    return team ? state : ownerless(state);
  },
  /* The create modal's branch picker (a server action, not /api/v1). */
  listBranches: async () => ({ ok: true, current: "main", branches: ["main", "feat/charge-backoff", "fix/idempotency-keys", "release/2026-11"] }),
  /* The box listings' reassign state (app/(boxes)/lib/reassign-view.ts): none in flight. */
  assignIncompleteAll: async () => new Map(),
  boxReassigning: () => false,
};
globalThis.__AGENTBOX_HUB_BACKEND = new Proxy(backend, {
  get(target, key) {
    if (key in target || typeof key === "symbol" || key === "then") return target[key];
    return async () => {
      log(`backend.${String(key)}() has no fixture`);
      return undefined;
    };
  },
});

if (!dev) {
  const rsf = join(hubDir, ".next/required-server-files.json");
  if (!existsSync(join(hubDir, ".next/BUILD_ID")))
    throw new Error("apps/hub has no production build: run `pnpm --filter @agentbox/hub build`, or use --dev");
  if (existsSync(rsf)) process.env.__NEXT_PRIVATE_STANDALONE_CONFIG ??= JSON.stringify(JSON.parse(readFileSync(rsf, "utf8")).config);
}
process.chdir(hubDir);
const next = createRequire(join(hubDir, "package.json"))("next");
const app = next({ dev, dir: hubDir, hostname: host, port });
await app.prepare();
const handle = app.getRequestHandler();

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${host}:${port}`);
  const p = url.pathname;
  const scenario = scenarioOf(req, url);
  if (!SCENARIOS[scenario]) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end(`unknown scenario "${scenario}": ${Object.keys(SCENARIOS).join(", ")}\n`);
    return;
  }
  if (p === "/scenarios") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(scenariosPage(scenario));
    return;
  }
  /* A page asked with ?scenario=: remember it in the cookie, and drop the param. */
  if (url.searchParams.has("scenario") && !p.startsWith("/api/") && !p.startsWith("/_next/")) {
    url.searchParams.delete("scenario");
    res.writeHead(302, { location: url.pathname + url.search, "set-cookie": `${COOKIE}=${scenario}; Path=/; SameSite=Lax` });
    res.end();
    return;
  }
  if (p === "/healthz") {
    /* What the CLI's ensureHub() reads to reuse a running hub instead of
       reclaiming the port. No `pid` and no `version` on purpose: with no pid
       there is nothing to kill, and with no version any CLI build reuses it. */
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, boxes: dataFor(scenario).boxes.length, events: 0, ui: true, cliEntry: true, profile: team ? "hetzner" : "localhost" }));
    return;
  }
  if (p === "/api/events") {
    /* Live refresh: an open stream that never fires, so a page stays as drawn. */
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": fixture\n\n");
    return;
  }
  if (p.startsWith("/api/rpc/")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const procedure = decodeURIComponent(p.slice("/api/rpc/".length));
    const rest = rpcToRest(procedure, req.method === "GET" ? url.searchParams.get("data") : body);
    const answer = rest && route(rest.method, rest.path, rest.query, rest.body, scenario, { team });
    res.setHeader("content-type", "application/json");
    if (!answer) {
      log(`unhandled RPC ${procedure}${rest ? ` (${rest.method} ${rest.path}${rest.query.size ? `?${rest.query}` : ""})` : ""} [${scenario}]`);
      res.writeHead(404);
      res.end(JSON.stringify({ json: { defined: false, code: "not_found", status: 404, message: "no fixture for this procedure" } }));
      return;
    }
    const { status = 200, json } = answer;
    if (status >= 400) {
      res.writeHead(status);
      res.end(JSON.stringify({ json: { defined: false, code: json?.error?.code ?? "internal", status, message: json?.error?.message ?? "error" } }));
      return;
    }
    res.writeHead(200);
    res.end(JSON.stringify({ json: rest.detailedOut ? { status, body: json } : json }));
    return;
  }
  if (p.startsWith("/api/v1/") || p.startsWith("/api/jobs/")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const answer = route(req.method ?? "GET", p, url.searchParams, body, scenario, { team });
    if (!answer) {
      log(`unhandled ${req.method} ${p}${url.search} [${scenario}]`);
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "no fixture for this route" } }));
      return;
    }
    const { status = 200, json, text, type } = answer;
    res.writeHead(status, { "content-type": type ?? (text != null ? "text/plain; charset=utf-8" : "application/json") });
    res.end(text ?? JSON.stringify(json));
    return;
  }
  current.run(scenario, () => handle(req, res));
}).listen(port, host, () => log(`ready on http://${host}:${port} (${dev ? "next dev" : "apps/hub/.next"}${team ? ", a hub with users" : ""})`));
