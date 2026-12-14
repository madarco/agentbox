/* The hub's /api/v1 on the Acme fixtures (acme.mjs): one entry per route a
   page or the CLI reads. `route()` returns { json } / { text } / { status }, or
   nothing when no fixture matches (scripts/fixture-hub.mjs logs those).
   Writes (POST/PATCH/DELETE) answer ok without changing anything, so a click
   in a screenshot session never fails loudly.

   Two hubs answer from the same data: a hub without users (the localhost
   profile, the default) and a hub with users (`team`: a deployed hub, signed
   in as Maya). Owners, people, teams and invitations show only on the second;
   the first answers the people routes 404, as a localhost hub does. */
import { NOW } from "./acme.mjs";
import { dataFor } from "./scenarios.mjs";
/* The usage stats run packages/usage-view's aggregation from its dist. Loaded
   apart, so an unbuilt usage-view fails only the routes that need it. */
let usageLib = null;
let usageViewError = null;
try {
  usageLib = { ...(await import("./activity.mjs")), ...(await import("../../packages/usage-view/dist/index.js")) };
} catch (e) {
  usageViewError = `usage fixtures unavailable (build packages/usage-view): ${e.message}`;
  console.warn(`[fixtures] ${usageViewError}`);
}
/* A scenario's ledger and stats (activity.mjs), made once per data set. */
const usageViews = new WeakMap();
const usageOf = (d) => {
  if (!usageLib) return null;
  if (!usageViews.has(d)) usageViews.set(d, { ...usageLib, ...usageLib.makeActivity(d, d.scale) });
  return usageViews.get(d);
};
const needUsage = (fn) => (m, q, d) => (usageOf(d) ? fn(m, q, d, usageOf(d)) : { __status: 503, __message: usageViewError });
const allUsageRows = (d) => (usageOf(d) ? usageOf(d).tokenRows() : d.usageRows);

/* Routes only a hub with users has: a localhost hub answers them 404. */
const TEAM_ONLY = /^\/api\/v1\/(organization|organizations|members|teams|invitations|me|users)(\/|$)/;
const NO_USERS = { __status: 404, __message: "This hub has no user accounts: it is a local hub." };

const GET = [
  [/^\/api\/v1\/health$/, (_, q, d) => ({ ok: true, apiVersion: "v1", version: d.system.hub.version, profile: d.system.hub.profile })],
  [/^\/api\/v1\/boxes$/, (_, q, d, t) => ({ boxes: ownerViews(d, d.boxes, t) })],
  [/^\/api\/v1\/boxes\/([^/]+)$/, ([id], q, d, t) => withBox(d, id, (b) => ownerViews(d, [b], t)[0])],
  [/^\/api\/v1\/boxes\/([^/]+)\/git$/, ([id], q, d) => withBox(d, id, d.boxGit)],
  [/^\/api\/v1\/boxes\/([^/]+)\/services$/, ([id], q, d) => withBox(d, id, d.boxServices)],
  [/^\/api\/v1\/boxes\/([^/]+)\/skills$/, ([id], q, d) => withBox(d, id, d.boxSkills)],
  [/^\/api\/v1\/open-targets$/, (_, q, d) => d.openTargets],
  [/^\/api\/v1\/projects$/, (_, q, d) => ({ projects: d.hubState.projects })],
  [/^\/api\/v1\/projects\/([^/]+)\/seed$/, ([id], q, d) => ({ custodyAvailable: true, seed: d.seeds[decodeURIComponent(id)] ?? null })],
  [/^\/api\/v1\/projects\/([^/]+)\/bots$/, ([id], q, d) => ({ bots: d.bots[decodeURIComponent(id)] ?? [] })],
  /* The create-box base-branch picker: main, and the branches of the project's boxes. */
  [/^\/api\/v1\/projects\/([^/]+)\/branches$/, ([id], q, d) => ({
    current: "main",
    branches: ["main", ...new Set(d.boxes.filter((b) => b.projectId === decodeURIComponent(id) && b.branch).map((b) => b.branch))],
  })],
  [/^\/api\/v1\/workspaces$/, (_, q, d) => ({ workspaces: d.workspaces })],
  [/^\/api\/v1\/approvals$/, (_, q, d) => ({ approvals: d.approvals })],
  [/^\/api\/v1\/providers$/, (_, q, d) => ({ providers: d.providers })],
  [/^\/api\/v1\/accounts$/, (_, q, d, t) => ({ ...d.accounts, accounts: d.accounts.accounts.map(({ owner, ...a }) => (t ? { ...a, owner } : a)) })],
  [/^\/api\/v1\/accounts\/policy$/, () => ({ onLimit: "ask" })],
  [/^\/api\/v1\/agents$/, () => ({
    agents: [
      { id: "claude", label: "Claude", installed: true },
      { id: "codex", label: "Codex", installed: true },
      { id: "opencode", label: "OpenCode", installed: true },
      { id: "pi", label: "Pi", installed: false },
      { id: "openclaw", label: "OpenClaw", installed: false },
    ],
  })],
  [/^\/api\/v1\/skills$/, (_, q, d) => d.skills],
  [/^\/api\/v1\/skills\/([^/]+)\/diff$/, ([name], q, d) => skillDiff(d, decodeURIComponent(name), q)],
  [/^\/api\/v1\/skills\/([^/]+)\/skill-md$/, ([name], q, d) => readSkillMd(d, decodeURIComponent(name))],
  [/^\/api\/v1\/skill-status$/, (_, q, d) => d.skillStatus],
  [/^\/api\/v1\/skill-machines$/, (_, q, d) => d.skillMachines],
  [/^\/api\/v1\/skill-machines\/([^/]+)\/compare$/, ([id], q, d) => d.skillCompare[decodeURIComponent(id)] ?? { __status: 404 }],
  [/^\/api\/v1\/skill-bindings$/, (_, q, d) => bindings(d, q)],
  [/^\/api\/v1\/skill-bindings\/resolve$/, (_, q, d) => resolveBindings(d, q)],
  [/^\/api\/v1\/system$/, (_, q, d) => d.system],
  [/^\/api\/v1\/custody$/, (_, q, d) => ({ ...d.custody, entries: d.custody.entries.filter((e) => !q.get("prefix") || `${e.path}/`.startsWith(`${q.get("prefix")}/`)) })],
  [/^\/api\/v1\/usage$/, (_, q, d) => usage(d, q)],
  [/^\/api\/v1\/usage\/stats$/, needUsage((_, q, d, u) => u.usageStats(u.usageStatsQuery(Object.fromEntries(q))))],
  [/^\/api\/v1\/usage\/share$/, () => ({ endpoint: SHARE_ENDPOINT, shares: SHARES, lastName: "acme-commerce" })],
  [/^\/api\/v1\/activity$/, needUsage((_, q, d, u) => u.activity(q))],
  [/^\/api\/v1\/skill-skips$/, (_, q, d) => ({ skipped: d.skillSkips })],
  [/^\/api\/v1\/accounts\/default$/, (_, q, d) => ({ defaults: Object.fromEntries(d.accounts.accounts.filter((a) => a.default?.global).map((a) => [a.agent, { account: a.id, source: "global", global: a.id }])) })],
  [/^\/api\/v1\/devices$/, (_, q, d, t) => devicesOf(d, t)],
  [/^\/api\/v1\/devices\/pending$/, (_, q, d) => d.pendingDevices],
  [/^\/api\/v1\/settings\/box-instructions$/, (_, q, d, t) => ({ text: BOX_INSTRUCTIONS, scope: t ? "user" : "hub", maxBytes: 16384 })],
  [/^\/api\/v1\/settings\/git-access$/, (_, q, d, t) => (t ? { mode: "gh", host: "github.com", login: "acme-bot", tokenPresent: true } : { mode: "local", host: "github.com", login: "maya-acme" })],
  [/^\/api\/v1\/settings\/git-identity$/, () => ({ identity: { name: "Acme Agents", email: "agents@example.com" } })],
  [/^\/api\/v1\/settings\/git-accounts$/, () => ({ available: true, accounts: [] })],
  [/^\/api\/v1\/tasks$/, (_, q, d) => ({ tasks: tasksOf(d).filter((t) => ["workspaceId", "boxId", "managerId", "assigneeUserId", "status"].every((k) => !q.get(k) || t[k] === q.get(k))) })],
  [/^\/api\/v1\/history\/sessions$/, (_, q, d, t) => ({ sessions: historyOf(d, t).filter((s) => !q.get("user") || s.user?.id === q.get("user")).slice(0, Number(q.get("limit") || 50)) })],
  /* ---- a hub with users ---- */
  [/^\/api\/v1\/organization$/, (_, q, d) => ({ organization: organization(d) })],
  [/^\/api\/v1\/organizations$/, (_, q, d) => ({ organizations: [organization(d)] })],
  [/^\/api\/v1\/members$/, (_, q, d) => ({ members: members(d), assignableRoles: ["owner", "admin", "member"], removals: [] })],
  [/^\/api\/v1\/teams$/, (_, q, d) => ({ teams: teams(d) })],
  [/^\/api\/v1\/invitations$/, (_, q, d) => ({ invitations: invitations(d).filter((i) => (q.get("status") ?? "pending") === "all" || i.status === (q.get("status") ?? "pending")) })],
  [/^\/api\/v1\/me$/, (_, q, d) => me(d)],
  [/^\/api\/v1\/me\/security$/, () => ({ twoFactorEnabled: true, backupCodes: { state: "counted", remaining: 8 }, passkeys: [], passkeysAvailable: false, organizationRequiresTwoFactor: false, setupRequired: false })],
  [/^\/api\/v1\/me\/github$/, (_, q, d) => ({ configured: true, linked: true, login: d.ME.github, githubId: 4_100_217 })],
  [/^\/api\/v1\/me\/git-identity$/, (_, q, d) => ({ identity: { name: d.ME.name, email: d.ME.email }, effective: { name: d.ME.name, email: d.ME.email, source: "profile" } })],
  [/^\/api\/v1\/users\/([^/]+)\/profile$/, ([id], q, d) => profile(d, decodeURIComponent(id))],
];

const BOX_INSTRUCTIONS = "Run `pnpm test` before every push. Open pull requests as drafts; a person marks them ready.";

/* ---- people (a hub with users) ---- */
const iso = (m) => new Date(NOW - m * 60_000).toISOString();
const ref = (p) => ({ id: p.id, name: p.name });
const byId = (d, id) => d.PEOPLE.find((p) => p.id === id);
const teamName = (d, id) => d.TEAMS.find((t) => t.id === id)?.name ?? null;

/* A box row as the hub answers it: the raw owner ids become the people, and
   on a hub with users the caller's `access` (Maya is an owner: she may do
   anything, and attach to her own boxes and to unowned ones). */
function ownerViews(d, rows, team) {
  return rows.map(({ ownerUserId, createdByUserId, ...r }) => {
    if (!team) return r;
    const owner = ownerUserId && byId(d, ownerUserId);
    const createdBy = createdByUserId && byId(d, createdByUserId);
    const access = { attach: !owner || owner.id === d.ME.id, reassign: true, manage: true, push: true, destroy: true };
    return { ...r, ...(owner ? { owner: ref(owner) } : {}), ...(createdBy ? { createdBy: ref(createdBy) } : {}), access };
  });
}

function devicesOf(d, team) {
  const { owners, ...rest } = d.devices;
  return {
    ...rest,
    devices: rest.devices.map((x) => {
      const p = team && owners[x.id] && d.personOf(owners[x.id]);
      return p ? { ...x, userId: p.id, user: ref(p) } : x;
    }),
  };
}

const organization = (d) => ({ id: d.ORG.id, name: d.ORG.name, slug: d.ORG.slug, requireTwoFactor: false, role: d.ME.role, active: true });

const members = (d) =>
  d.PEOPLE.map((p) => ({
    id: `member_${d.ORG.id}_${p.id}`,
    userId: p.id,
    name: p.name,
    email: p.email,
    role: p.role,
    createdAt: iso(p.joined),
    teams: p.teams.map((id) => ({ id, name: teamName(d, id) })),
    hasSecondFactor: p.secondFactor,
    isSelf: p.id === d.ME.id,
    canManage: p.id !== d.ME.id,
  }));

const teams = (d) =>
  d.TEAMS.map((t) => ({
    id: t.id,
    name: t.name,
    createdAt: iso(t.age),
    isDefault: t.isDefault,
    members: d.PEOPLE.filter((p) => p.teams.includes(t.id)).map((p) => ({ userId: p.id, name: p.name, email: p.email })),
  }));

const invitations = (d) =>
  d.INVITATIONS.map((i) => ({
    id: i.id,
    email: i.email,
    role: i.role,
    status: i.status,
    teamId: i.teamId,
    teamName: teamName(d, i.teamId),
    inviterName: d.personOf(i.inviter).name,
    createdAt: iso(i.created),
    expiresAt: iso(i.created - i.days * 24 * 60),
    canManage: true,
  }));

const me = (d) => ({
  user: { id: d.ME.id, name: d.ME.name, email: d.ME.email, image: null, createdAt: iso(d.ME.joined) },
  organization: { id: d.ORG.id, name: d.ORG.name },
  role: d.ME.role,
  teamIds: d.ME.teams,
  teamId: d.ME.teams[0],
  twoFactorEnabled: true,
  setupRequired: false,
});

function profile(d, id) {
  const p = byId(d, id);
  if (!p) return { __status: 404 };
  return {
    user: { id: p.id, name: p.name, email: p.email, image: null },
    role: p.role,
    memberSince: iso(p.joined),
    gitIdentity: { name: p.name, email: p.email, source: "profile" },
    github: { configured: true, linked: Boolean(p.github), ...(p.github ? { login: p.github } : {}) },
  };
}

/* The workspace tasks the boxes work on, each on its box owner's list. */
function tasksOf(d) {
  const list = [];
  let order = 0;
  for (const b of d.boxes) {
    if (!b.tasks?.current) continue;
    const p = b.ownerUserId && byId(d, b.ownerUserId);
    list.push({
      id: b.tasks.current.id,
      workspaceId: d.projects.find((x) => x.id === b.projectId)?.workspaceId ?? "fx-commerce",
      projectId: b.projectId,
      title: b.tasks.current.title,
      status: b[`${b.agent}Activity`] === "waiting" ? "blocked" : "in_progress",
      order: order++,
      boxId: b.id,
      ...(b.managerId ? { managerId: b.managerId } : {}),
      createdBy: "manager",
      ...(p ? { assigneeUserId: p.id, assignee: ref(p), authorUserId: d.ME.id, author: ref(d.ME) } : {}),
      createdAt: new Date(b.createdAt).toISOString(),
      updatedAt: new Date(b.lastActivity).toISOString(),
    });
  }
  return list;
}

/* Recorded sessions (GET /history/sessions), newest first; on a hub with users
   each names the person it ran for: the subscription's owner. */
function historyOf(d, team) {
  const ownerOf = (account) => d.accounts.accounts.find((a) => `${a.agent}/${a.id}` === account)?.owner;
  return d.sessions
    .map((s) => {
      const rows = d.usageRows.filter((r) => r.session === s.session);
      const at = rows.map((r) => r.at);
      const box = s.boxId && d.boxes.find((b) => b.id === s.boxId);
      const user = team && ownerOf(s.account);
      return {
        id: s.session,
        key: s.session,
        agent: s.agent,
        boxId: s.boxId ?? null,
        boxName: s.box ?? null,
        provider: box?.provider ?? (s.box ? "docker" : null),
        hostId: rows[0]?.host ?? null,
        projectRepoUrl: `git@github.com:${s.project}.git`,
        account: s.account,
        ...(user ? { user } : {}),
        parentSessionId: null,
        title: s.title,
        firstTs: at.length ? new Date(Math.min(...at) - 3_600_000).toISOString() : null,
        lastTs: at.length ? new Date(Math.max(...at)).toISOString() : null,
        turns: rows.reduce((n, r) => n + r.messages, 0),
        inputTokens: rows.reduce((n, r) => n + r.inputTokens, 0),
        outputTokens: rows.reduce((n, r) => n + r.outputTokens, 0),
        createdAt: at.length ? new Date(Math.min(...at) - 3_600_000).toISOString() : iso(60),
        updatedAt: at.length ? new Date(Math.max(...at)).toISOString() : iso(60),
      };
    })
    .sort((a, b) => (b.lastTs ?? "").localeCompare(a.lastTs ?? ""));
}

/* POSTs that answer more than ok: the invitation link a signed-out person opens, and a new invitation. */
function post(d, path, body) {
  let b = {};
  try {
    b = JSON.parse(body || "{}");
  } catch {}
  if (path === "/api/v1/invitations/lookup") {
    const i = d.INVITATIONS[0];
    if (b.token !== d.INVITE_TOKEN) return { status: 404, json: { error: { code: "not_found", message: "This invitation is not valid: it was revoked, used or has expired." } } };
    return { json: { invitation: { email: i.email, role: i.role, organizationName: d.ORG.name, teamName: teamName(d, i.teamId), inviterName: d.personOf(i.inviter).name, expiresAt: iso(i.created - i.days * 24 * 60), accountExists: false } } };
  }
  /* `agentbox hub login` on build-server: its code is the one the Devices page shows waiting. */
  if (path === "/api/v1/devices/code") {
    const code = d.pendingDevices.pending[0];
    return { status: 201, json: { deviceCode: "fx-device-code-build-server", userCode: code.userCode, verificationPath: `/settings/devices?code=${code.userCode}`, expiresIn: 900, interval: 5 } };
  }
  if (path === "/api/v1/devices/token") return { status: 400, json: { error: { code: "authorization_pending", message: "Waiting for approval." } } };
  if (path === "/api/v1/invitations") {
    const email = typeof b.email === "string" && b.email ? b.email : "new.hire@example.com";
    const invitation = { id: "fx-new-invitation", email, role: b.role ?? "member", status: "pending", teamId: b.teamId ?? null, teamName: b.teamId ? teamName(d, b.teamId) : null, inviterName: d.ME.name, createdAt: iso(0), expiresAt: iso(-(b.expiresInDays ?? 7) * 24 * 60), canManage: true };
    return { status: 201, json: { invitation, path: "/invite/fx-new-invitation-7r2k9w4m" } };
  }
  return null;
}

function box(d, id) {
  const b = d.boxes.find((x) => x.id === decodeURIComponent(id) || x.name === decodeURIComponent(id));
  return b ? b : { __status: 404 };
}

function withBox(d, id, fn) {
  const b = box(d, id);
  return b.__status ? b : fn(b);
}

function bindings(d, q) {
  const skillBindings = d.skillBindings;
  const scope = q.get("scope");
  if (!scope) return skillBindings;
  const scopeId = q.get("scopeId") || undefined;
  const map = scope === "global" ? skillBindings.global : (skillBindings[scope]?.[scopeId] ?? {});
  return { scope, ...(scopeId ? { scopeId } : {}), bindings: map };
}

function resolveBindings(d, q) {
  const repo = q.get("repo");
  const projectKey = q.get("projectKey") || (repo ? repo.replace(/^git@([^:]+):/, "$1/").replace(/^https?:\/\//, "").replace(/\.git$/, "") : undefined);
  const set = d.resolveSkills({ boxId: q.get("boxId") || undefined, projectKey, workspaceId: q.get("workspaceId") || undefined });
  return { library: true, ...(projectKey ? { projectKey } : {}), skills: set };
}

function skillDiff(d, name, q) {
  const s = d.skills.skills.find((x) => x.name === name);
  const diff = d.skillDiffs[name];
  if (!s || !diff) return { __status: 404 };
  return { name, from: q.get("from") || s.current, to: q.get("to") || s.pending?.version, files: diff.files, findings: diff.findings };
}

function readSkillMd(d, name) {
  const s = d.skills.skills.find((x) => x.name === name);
  if (!s) return { __status: 404 };
  const content = d.skillMd[name] ?? `---\nname: ${name}\ndescription: ${s.description}\n---\n\n# ${name}\n`;
  return { name, version: s.current, content, files: [{ path: "SKILL.md", size: content.length, mode: 0o644 }] };
}

/* GET /api/v1/usage over usageRows: the route's filters, window and grouping. */
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const DIM = {
  agent: (r) => r.agent,
  account: (r) => r.account,
  box: (r) => r.box,
  project: (r) => r.project,
  host: (r) => r.host,
  model: (r) => r.model,
  session: (r) => r.session,
};
const LABEL = { box: (r) => r.boxName, project: (r) => r.projectUrl, session: (r) => r.title };

function usage(d, q) {
  const time = (raw) => {
    const rel = /^(\d+)([mhdw])$/.exec(raw);
    return rel ? NOW - Number(rel[1]) * UNIT_MS[rel[2]] : Date.parse(raw);
  };
  const since = q.get("since") ? time(q.get("since")) : -Infinity;
  const until = q.get("until") ? time(q.get("until")) : Infinity;
  const tz = Number(q.get("tzOffset") || 0) * 60_000;
  const by = (q.get("by") || "").split(",").map((d) => d.trim()).filter(Boolean);
  const limit = Number(q.get("limit") || 200);
  const keyOf = (d, r) => (d === "day" ? new Date(r.at + tz).toISOString().slice(0, 10) : DIM[d](r));
  const rows = allUsageRows(d).filter((r) => {
    if (r.at < since || r.at >= until) return false;
    if (q.get("box") && r.box !== q.get("box") && r.boxName !== q.get("box")) return false;
    if (q.get("project") && !r.project.includes(q.get("project")) && !r.projectUrl.includes(q.get("project"))) return false;
    return ["agent", "account", "host", "model"].every((k) => !q.get(k) || r[k] === q.get(k));
  });
  const sum = (list) => {
    const t = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 0 };
    for (const r of list) for (const k of Object.keys(t)) t[k] += r[k];
    return { ...t, totalTokens: t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens, sessions: new Set(list.map((r) => r.session)).size };
  };
  const totals = sum(rows);
  if (by.length === 0) return { totals, groups: [], truncated: false };
  const buckets = new Map();
  for (const r of rows) {
    const id = JSON.stringify(by.map((d) => keyOf(d, r)));
    buckets.set(id, [...(buckets.get(id) ?? []), r]);
  }
  let groups = [...buckets.values()].map((list) => ({
    keys: Object.fromEntries(by.map((d) => [d, keyOf(d, list[0])])),
    labels: Object.fromEntries(by.filter((d) => LABEL[d]).map((d) => [d, LABEL[d](list[0])])),
    ...sum(list),
  }));
  const dayDim = by.includes("day");
  groups.sort((a, b) => (dayDim && a.keys.day !== b.keys.day ? (a.keys.day < b.keys.day ? 1 : -1) : b.totalTokens - a.totalTokens));
  const truncated = groups.length > limit;
  groups = groups.slice(0, limit);
  if (dayDim) groups.sort((a, b) => a.keys.day.localeCompare(b.keys.day));
  return { totals, groups, truncated };
}

/* The usage share. Nothing is ever posted: the POST answers here, a preview
   with the share the hub would send, a "share" with a made-up link. */
const SHARE_ENDPOINT = "https://agent-box.sh/api/share";
const SHARES = [{ endpoint: SHARE_ENDPOINT, origin: "https://agent-box.sh", id: "q4Xb7Lm2", url: "https://agent-box.sh/s/q4Xb7Lm2", createdAt: new Date(NOW - 6 * 86_400_000).toISOString() }];
function share(d, body) {
  const usageView = usageOf(d);
  if (!usageView) return { status: 503, json: { error: { code: "backend_unavailable", message: usageViewError } } };
  let b = {};
  try {
    b = JSON.parse(body || "{}");
  } catch {
    return { status: 400, json: { error: { code: "invalid_request", message: "body must be JSON" } } };
  }
  if (typeof b !== "object" || b === null || Array.isArray(b))
    return { status: 400, json: { error: { code: "invalid_request", message: "body must be a JSON object" } } };
  const q = usageView.usageStatsQuery({ since: b.since, until: b.until, tz: b.tz, range: b.range, subscription: b.subscription });
  const shared = usageView.toShare(usageView.usageStats(q), typeof b.name === "string" && b.name ? b.name : undefined);
  if (b.preview === true) return { json: { share: shared, endpoint: SHARE_ENDPOINT, bytes: Buffer.byteLength(JSON.stringify(shared)) } };
  return { status: 201, json: { url: "https://agent-box.sh/s/Z8kP3nQa", id: "Z8kP3nQa", createdAt: new Date(NOW).toISOString() } };
}

/* `scenario`: which data set answers (fixtures/scenarios.mjs), default full.
   `team`: the hub has users (fixture-hub --team), signed in as Maya. */
export function route(method, path, query, body, scenario = "full", { team = false } = {}) {
  const d = dataFor(scenario);
  if (method === "POST" && path === "/api/v1/usage/share") return share(d, body);
  const answer = (json) => {
    if (json && json.__status === 503) return { status: 503, json: { error: { code: "backend_unavailable", message: json.__message } } };
    if (json && json.__status) return { status: json.__status, json: { error: { code: "not_found", message: json.__message ?? "not found" } } };
    return { json };
  };
  if (!team && TEAM_ONLY.test(path)) return answer(NO_USERS);
  if (method !== "GET") return post(d, path, body) ?? { json: { ok: true } };
  for (const [re, fn] of GET) {
    const m = re.exec(path);
    if (!m) continue;
    return answer(fn(m.slice(1), query, d, team));
  }
  return null;
}

export { dataFor, SCENARIOS } from "./scenarios.mjs";
