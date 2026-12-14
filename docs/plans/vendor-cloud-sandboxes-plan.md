# Vendor cloud sandboxes (Claude Code cloud, Codex cloud, Cursor / Grok Build): plan

Status: **draft** (2026-12-02). Design only; no product code ships with this doc. Phase 0 gates the rest; its Claude and Codex parts are done (§5, Phase 0 results).

Related: [`sandbox-benchmark-plan.md`](../sandbox-benchmark-plan.md) and [`bench-lab-plan.md`](../bench-lab-plan.md)
(the /bench pipeline), [`agent-history-plan.md`](../agent-history-plan.md) and
[`agent-live-status-plan.md`](../agent-live-status-plan.md) (transcripts, tokens, status),
[`workspaces-tasks-manager-plan.md`](../workspaces-tasks-manager-plan.md) (managers, timeline),
[`agents.md`](../agents.md) (service agents), [`cloud-providers.md`](../cloud-providers.md).

Legend: **[T]** tested on the owner's Mac while writing this plan (claude 2.1.334, codex-cli 0.160.1, grok
0.2.112); **[D]** read in the vendor's public docs on 2026-12-02; **[I]** inferred, not confirmed; unmarked =
design.

## 1. Summary

Anthropic, OpenAI and Cursor each run coding agents in their own cloud VMs now. None of them is an agentbox
provider, and none can become one: a `Provider` needs `exec` (`packages/core/src/provider.ts:661`), and
`createCloudProvider` builds the whole lifecycle on `backend.exec` + file upload. Claude Code cloud gives no
shell at all, Cursor gives none through its API. Codex is the exception: its environments' SSH is a real shell
the host can script [T], so a thin Codex provider with exec and port forwards (but no create/destroy) is possible.

So the plan does not add three providers. It adds three tiers of integration, cheapest first:

| Tier | What agentbox does | What the user gets | Needs |
|---|---|---|---|
| **A. Watch** | lists the vendor's cloud sessions in the hub next to boxes, launches new ones through `/api/v1`, pulls their diffs and PRs into the workspace timeline, times them for /bench from outside | one place for every agent run, wherever it runs | the vendor's CLI login or API key on the PC/hub |
| **B. Guest kit** | installs `agentbox-ctl` in the vendor's VM through its setup script, so `agentbox.yaml` services, the history shipper and the resource sampler run there and dial out to the hub | the same project setup and the same metrics in a vendor VM as in a box | a hub the VM can reach (control box or `hub expose --tunnel`), a ctl that works without inbound |
| **C. Runner** | runs the vendor's self-hosted runner/worker **inside an agentbox box**, as a service agent | the vendor's UI and agent loop, on our sandbox with our VNC, relay, checkpoints and bench | Claude Team/Enterprise, Grok Build Enterprise (pools), or an OpenAI API key |

Tier A is worth building for all three vendors. Tier B is the answer to "same setup across sandboxes" where the
vendor lets us install things (all three do, as root). Tier C gives full parity but is plan-gated; it is the
long-term answer if the owner has the tiers.

## 2. The three products today

### 2.1 Claude Code cloud sessions (claude.ai/code, desktop Code tab, `claude --cloud`)

- **VM:** fresh Ubuntu 24.04 per session, fixed universal image, ~4 vCPU / 16 GB / 30 GB [D]. Docker, Postgres,
  Redis, Chrome preinstalled [D]. Base image cannot be replaced; a root setup script (≤64 KB) runs first and its
  result is snapshotted if it finishes in ~5 min, kept ~7 days [D]. SessionStart hooks run on every start/resume
  [D]. Idle VMs pause after minutes and are reclaimed; processes do not survive [D].
- **Network:** None / Limited (allowlist + your domains) / Full [D]. A hub domain must be on the allowlist for
  Tier B.
- **Programmatic surface:** `claude --cloud "<task>"`, `--environment <id>`, `--teleport [session]` exist [T].
  `claude -p … --cloud <id> --output-format json` returns `{ok, session_id, url}` [D]. **No documented list,
  status, transcript or diff API** [D]. `claude agents --json --all` lists `interactive` and `background`
  sessions only; no cloud kind appeared, but none was running [T]. Routines have a `/fire` API that returns a
  session id/url [D]. Auth is the claude.ai subscription, never an API key [D].
- **Shell / ports / desktop:** none [D].
- **Git:** GitHub through the Claude GitHub App or `/web-setup`; the proxy blocks GraphQL (`gh pr` fails),
  tag pushes and branch deletes [D]. Other hosts only as an uploaded bundle with no push [D].
- **Metrics:** OpenTelemetry export if `CLAUDE_CODE_ENABLE_TELEMETRY` + `OTEL_*` are set on the environment;
  rows carry `ccr.session.id` [D]. `CLAUDE_CODE_REMOTE=true` and `CLAUDE_CODE_REMOTE_SESSION_ID` are set in the VM
  [D]. The transcript JSONL should be under `~/.claude/projects` in the VM, like a local session [I].
- **Self-hosted environments** (public beta, Team/Enterprise): a runner polls `api.anthropic.com` outbound-only,
  claims a session, clones with your git credentials (any host) and spawns Claude Code; has `--capacity`,
  `--retire-at`, Prometheus metrics [D].

### 2.2 OpenAI Codex cloud

- **VM:** current environments run each task in its own VM, built by a conversational install script and
  **published** as a filesystem snapshot; task state recoverable 7 days [D]. Plus: 2 vCPU / 8 GiB / 8 GiB; Pro and
  above: 4 / 16 / 32 [D]. Legacy `codex-universal` containers still back Code Review [D]. Docker in the VM is not
  documented.
- **Network:** full, or package-manager preset + domains; Tailscale supported [D]. Egress IPs published [D].
- **Programmatic surface:** `codex cloud exec | status | list | apply | diff` [T]. `codex cloud list --json`
  returns `{tasks: [], cursor}` [T]; task fields `id, url, title, status, updated_at, environment_id, summary,
  attempt_total` [D]. No follow-up, cancel, log or environment API [D]. ChatGPT login only, no API key [D].
- **Shell / ports / desktop:** SSH through `codex tcp-tunnel --environment-id` as the ProxyCommand, `agent@ccarenv_b64_…`,
  scriptable with `BatchMode` [T]; private HTTPS previews per port, `401` without the ChatGPT session [T]; a desktop
  viewer for computer use, not in every task [D].
- **The CLI and the new environments [T]:** `codex cloud exec|list` see no `ccarenv_` environment and none of their
  chats, so they cover only legacy cloud tasks.
- **Git:** GitHub and GitLab.com; the agent commits or opens a PR [D].
- **Metrics:** none for cloud tasks [D].
- **Related, not the same product:** the Agents API (`OpenAI-Beta: agents=v1`, API key) runs the Codex harness on
  OpenAI sandboxes or a `self_hosted` environment [D].

### 2.3 Cursor cloud agents, now Grok Build

`cursor.com/docs` redirects to `docs.grok.com/build` and the installed `agent` binary is "Grok Build TUI" [T]; the
API host is still `api.cursor.com` and the file is still `.cursor/environment.json` [D]. This plan calls the vendor
**cursor** in code until the rename settles (decision 2).

- **VM:** Ubuntu VM on AWS, defined by **a Dockerfile** in `.cursor/environment.json` (`build.dockerfile`), a
  snapshot id, or agent-led setup; plus `install` (cached), `start` (every boot), `terminals` (tmux) [D]. Hardware
  and lifetime not published [D]. Docker-in-docker works with caveats (fuse-overlayfs, iptables-legacy, pinned
  Docker CE) [D]. Cloudflare Tunnel works [D].
- **Network:** allow all / default + allowlist / allowlist only [D].
- **Programmatic surface:** the most complete. REST v1 at `api.cursor.com`, API key: create agent (repos, ref,
  model, `autoCreatePR`, env vars, `env.type` cloud|pool|machine), list, get, runs (follow-up), SSE stream, cancel,
  artifacts, archive, delete, `/usage` (tokens per run) [D]. Rate limits 100 launches/min, 20 stream/min [D].
- **Shell / ports / desktop:** full desktop with user takeover, shared tmux terminal, forwarded ports, all in their
  UI; no SSH [D].
- **Git:** GitHub, GitLab, Bitbucket Cloud, Azure DevOps through their app; works on `cursor/…` branches [D].
- **Self-hosted machines/pools:** `cursor-agent worker start`, outbound-only, tools run on your worker, optional X11
  computer use; pools need Enterprise [D].

## 3. Feature matrix

What each agentbox feature can be in each vendor, per tier. **yes** = expected to work, **vendor** = the vendor
already has its own and we link to it, **no** = not possible, **?** = Phase 0 decides.

| agentbox feature | Claude cloud | Codex cloud | Cursor | Tier C (runner in a box) |
|---|---|---|---|---|
| Listed in hub / tray / `ls` | A: launched-by-us only [T] | A: legacy CLI tasks only; new environments' chats invisible [T] | A: yes (API) | yes (it is a box) |
| Launch via `/api/v1` | A: yes (`--cloud`) | A: yes (`cloud exec`) | A: yes (API) | yes |
| Diff / PR into the timeline | A: PR via GitHub | A: `cloud diff` | A: artifacts, PR | yes |
| Stop / archive | no | no | A: yes | yes |
| `agentbox.yaml` services | B: yes, survive between turns [T] | B: yes, no sudo [T] | B: yes (`start`) | yes |
| Transcript, tokens, live status | B: yes, mirrored JSONL [T] | B: no rollout on disk [T] | A: tokens via `/usage` | yes |
| /bench boot + turn latency (outside) | A: yes | A: yes | A: yes | yes |
| /bench resource sampler, work score, disk | B: yes [T] | B: yes, no PSI [T] | B: yes | yes |
| VNC | no | B: our noVNC over `ssh -L` [I] | vendor desktop | yes |
| Web preview URL | no | vendor previews (browser-only, `401` to the hub) [T] | vendor ports | yes |
| Host tools (`gh`, `aws` via relay) | B: ? needs ctl to dial out | B: yes, hub pulls over SSH like Hetzner [I] | B: ? | yes |
| Checkpoints, pause/resume | vendor snapshot | vendor publish | vendor snapshot | yes |
| DinD | yes after `sudo dockerd` [T] | yes, rootless, running [T] | vendor (caveats) | yes |
| Subscriptions / hot switch, skills, memory | no (vendor login) | no | no | yes |
| Our Dockerfile.box as the image | no (fixed image) | no | B: **yes**, `build.dockerfile` | yes |

The honest reading: in the vendors' own VMs (A and B) agentbox adds visibility, one launch surface, metrics and
`agentbox.yaml`; it cannot add VNC, host tools or subscription switching where the vendor has no inbound path.
Everything else needs Tier C.

## 4. Model

### 4.1 Vendor sessions are not boxes

A new hub domain, `apps/hub/app/(vendor-sessions)/{api,components,lib}`, contract in
`packages/hub-api/src/vendor-sessions.ts`, backend slice assembled by `apps/hub/lib/hub-backend.ts` (never appended
to it). A row:

```
VendorSession {
  vendor: 'claude' | 'codex' | 'cursor'
  id, url                    // vendor id + deep link to its UI
  title, status              // status mapped to queued|running|waiting|done|failed|cancelled
  repo?, branch?, pr?        // pr in the same shape as Box.pr
  environmentId?
  startedAt?, updatedAt
  usage?: { input, output, cacheRead, cacheWrite }   // when the vendor gives it
  launchedBy?: 'agentbox'    // we started it, so we know its id even without a list API
  boxLike?: { boxId }        // Tier B: the guest's registration, when one exists
}
```

Not a `Box` because every box action (`exec`, attach, start/stop, git through the relay) would have to say "no".
It sits next to boxes in the UI, the way managers do. The box payload is unchanged, so the tray and the
agentbox-status plugin keep working; both get a new optional section later.

### 4.2 Sources

One adapter per vendor behind a small interface (`list`, `get`, `launch`, `diff`, `cancel?`, `usage?`):

- **cursor:** REST v1 with an API key stored like the other cloud keys (`agentbox cursor login` writing
  `~/.agentbox/secrets.env`, shown in `agentbox credentials`). Works the same on a local hub and a control box.
- **codex:** shells `codex cloud list|status|diff --json` with the PC's ChatGPT login. Local hub only at first; on a
  control box the PC would have to forward the list (backlog, same shape as host manager detection).
- **claude:** sessions agentbox launched (`--output-format json` gives id + url) are always known. Phase 0 looks for
  a way to list the others (`claude agents`, the teleport picker's source); if there is none, the list shows only
  ours and says so.

Polling: every 30 s while a hub client is connected, never faster than the vendor's rate limit; changes emit the
existing SSE refetch signal.

### 4.3 Guest kit (Tier B)

`agentbox vendor kit <vendor>` prints (or writes into the repo) the vendor's setup snippet:

- claude: a setup script for the environment + a SessionStart hook that starts ctl on every resume;
- codex: an install script + start skill;
- cursor: an `environment.json` whose `build.dockerfile` can point at our box Dockerfile, `start: agentbox-ctl …`.

The snippet installs the static `agentbox-ctl` bundle, writes a **per-session enrollment token** (box-scoped, never
the hub admin token: the VM is the vendor's, not ours), and runs ctl in a new **outbound mode**: it registers with
the hub as a box with `provider: <vendor>-cloud` and no lifecycle capabilities, and dials out for RPCs instead of
being polled. Today the cloud path is host-pulled (`CloudBoxPoller` long-polls the box's preview URL); a vendor VM
without inbound cannot be polled, so outbound mode is the relay protocol over a box-initiated long poll, not a new
channel. Phase 0 measures whether that is needed for every vendor (Codex previews and Cursor ports might be
pollable).

### 4.4 Runner (Tier C)

The runner is a daemon the box hosts with no TUI of its own, which is exactly a **service agent** (`caps.surface:
'service'`, like openclaw): a registry row whose units ctl supervises, with the vendor token as its credential.
`agentbox claude-runner` / `cursor-worker` create a normal box on any provider, so every agentbox feature works,
and the vendor's UI shows the box as a runner. One box serves one session at a time (`--capacity 1`), and the hub
can scale boxes for a pool later.

### 4.5 /bench

New placements, one per product: `claude-cloud`, `codex-cloud`, `cursor-cloud` in `BENCH_PROVIDERS`
(`packages/usage-view/src/bench.ts:21`), `size` from what the guest kit reads (`4c-16g`) or the published plan size,
`location` null. The agent dimension stays `claude`/`codex`; Cursor's agent is `other` until decision 2.

| Metric | Source | Tier |
|---|---|---|
| Launch → first event, launch → done | hub vendor adapter, wall clock | A |
| Failure categories | adapter error mapping onto `BENCH_LIFECYCLE_ERRORS` | A |
| Tokens/s, TTFT | Cursor `/usage` + run times; claude/codex transcripts via the guest shipper | A / B |
| Steal, PSI, cgroup throttling, work score, disk MB/s | ctl resource sampler and probes in the guest | B |
| List price | "included in plan" + plan name, no per-hour figure | - |

Rows come from **bench lab** first (owner-only, `AGENTBOX_BENCH_LAB=1`): the lab matrix gains vendor targets that
launch a fixed task through the hub adapter with the guest kit installed. User submissions follow only if
`bench.share` users actually run vendor sessions through agentbox. The public page labels these rows "managed agent
VM": their boot time includes the vendor's queue and agent start, so they are not comparable row-for-row with a
bare sandbox.

## 5. Phases

One PR into `nightly` per phase; public docs (`apps/web/content/docs/`) updated in the same PR.

### Phase 0: measurements (S, gates everything)

Live, on the owner's accounts, results written back into §2 with [T]:

- **claude:** launch `claude --cloud` on `agentbox-test-repo`; does `claude agents --json --all` or any other CLI
  surface list it; transcript path in the VM; `nproc`, memory, cgroup v2 / PSI readable; is the setup-script
  snapshot reused; can a SessionStart hook start a daemon that survives the turn; reach a `hub expose --tunnel
  cloudflare` URL with network Limited + the tunnel domain; does OTEL export work from it.
- **codex:** `codex cloud exec` then `list/status/diff --json` shapes; what "Set up SSH" really is (if it gives
  `exec`, codex could get a thin provider later); docker in the VM; can a preview reach port 6080 (our noVNC).
- **cursor:** API key; launch with `environment.json` using our box Dockerfile; DinD; `/usage` and run timestamps;
  reach the tunnel; desktop takeover protocol.
- **ctl outbound:** can the ctl history shipper and sampler run against a hub they cannot be polled from, or does
  every box→hub RPC go through `CloudBoxPoller`.
- **Plans:** which tiers the owner has (decision 1), and the vendors' terms on publishing benchmarks (decision 3).

**Verify:** this doc's §2 and §3 have no `?` left for the tiers the owner chooses to build.

#### Phase 0 results: Claude Code cloud (2026-12-02)

Run on the owner's Ultra account, `Default` environment (network Limited), repo `madarco/agentbox-test-repo`,
session `session_01A3UmwnGAvaQTvnts5tbfC3`. The probe and a listener behind a Cloudflare quick tunnel lived in a
scratch dir; the hub and this checkout were not touched. All [T].

- **Launch.** `claude --cloud "<task>"` refuses `-p` ("interactive only") but needs no interaction: it prints
  `Created cloud session: <title>`, `View: https://claude.ai/code/session_…`, `Resume with: claude --teleport
  session_…` and exits in about 2 s. The hub can run it under a PTY and parse those three lines. In a folder Claude
  Code has not trusted yet it stops at the workspace-trust prompt, so the hub must launch from a trusted checkout.
- **Follow-up.** `claude -p "<msg>" --cloud <session_id> --output-format json` returns
  `{ok, session_id, url}` at once and the message runs in the same VM. There is still no list, status or transcript
  call: the turn's answer was only readable in the claude.ai page.
- **Session shape.** The session got environment `Default`, a branch `claude/<slug>-<suffix>` (not pushed while it
  had no commits), and model **Opus 4.8** while the local CLI defaults to Opus 5.5. A bench row has to record the
  model the vendor picked.
- **The agent is a gate.** The cloud agent refused `curl … probe.sh && bash` from a tunnel URL as an exfiltration
  pattern. It ran the same script once the script was pasted inline with its purpose. So the guest kit (§4.3) must
  live in the repo or in the environment's setup script, never as a download from a URL in the prompt.
- **VM.** Firecracker (PID 1 is `process_api --firecracker-init`, no `/dev/kvm`), 4 vCPU Intel Xeon @ 2.30 GHz,
  16 GB RAM, no swap, `/dev/vda` 252 GB with 61 GB free. Runs as root, `sudo` works. It booted at 10:21:41, two
  seconds after the CLI was launched, so VMs are pre-warmed.
- **Bench probes work.** cgroup **v1** with no CPU quota and no memory limit, PSI under `/proc/pressure`, steal in
  `/proc/stat`. Buffered disk write ~802 MB/s; sha256 over 1 KB blocks ~1.08 M/s per core. ctl's sampler reads
  cgroup v2 only and skips missing files (`packages/ctl/src/resource-sampler.ts:443,496`). That is enough here:
  v1 shows no limits to be throttled against, and steal and PSI are readable.
- **Persistence.** The same VM (same boot time) served a follow-up after a 6-minute gap, and a `setsid nohup`
  background loop from the first turn was still alive. How long an idle VM lives before it is reclaimed is not
  measured yet.
- **Docker.** The CLI is installed and no daemon runs; `sudo dockerd` was ready in 1 s and `docker run alpine:3`
  worked (registry egress is allowlisted).
- **No agent process in the VM.** `pgrep claude` finds nothing: the agent loop runs outside the VM and tools reach it
  through `process_api`. A transcript is still mirrored at
  `/root/.claude/projects/-home-user-<repo>/<uuid>.jsonl` (496 KB after three turns). Its entry types are the usual
  claude ones (`user`, `assistant`, `system`, `attachment`, `ai-title`, `last-prompt`, `queue-operation`,
  `tools-used`) plus `atis-latch`. The claude history parser should read it if it skips unknown types.
- **Network.** All egress goes through a proxy at `127.0.0.1:43453` (`HTTP(S)_PROXY`), documented in
  `/root/.ccr/README.md`. A host off the allowlist gets `403` on `CONNECT`; `*.trycloudflare.com` is off it. Tier B
  needs the hub's domain on the environment's allowlist, or network Full, and a stable hostname: a quick tunnel's
  name changes every run.
- **Telemetry.** No `OTEL_*` or `CLAUDE_CODE_ENABLE_TELEMETRY` is set by default.

#### Phase 0 results: ctl outbound (2026-12-02, read only)

[R] Every cloud box's ctl talks to an in-box bridge at `http://127.0.0.1:8788`
(`packages/sandbox-cloud/src/cloud-provider.ts:676`), which the host's `CloudBoxPoller`
(`packages/relay/src/cloud-poller.ts:115`) long-polls over the box's preview URL. Nothing in the box dials the host.
ctl itself only reads `AGENTBOX_RELAY_URL` + token (`packages/ctl/src/relay-env.ts`), so Tier B needs one of two
things: a hub endpoint serving the same `/rpc` surface that ctl can call directly, or a small in-box bridge mode that
long-polls the hub instead of waiting to be polled. Claude's VM has no inbound path at all, so Tier B cannot work
without one of them.

#### Phase 0 results: Codex cloud (2026-12-02)

Run on the owner's Pro account from the ChatGPT web UI ("Cloud: Default environment", no repo). The same probe was
pasted inline; the agent ran it, with small edits of its own (it dropped process arguments and proxy values). All
[T].

- **CLI surfaces.** `codex cloud exec` needs `--env` and answered "no cloud environments are available for this
  workspace": the web UI's "Default environment" is not one the CLI sees. The task started in the web UI does **not**
  appear in `codex cloud list --json` (still `{"tasks": [], "cursor": null}`), and its page lives at
  `chatgpt.com/local/<uuid>`. `codex cloud` (the TUI, the only CLI place that lists environments) cannot run under the
  PTY harness ("cursor position could not be read"). So Tier A for Codex covers only tasks the CLI creates in a
  repo environment; the web UI's tasks are invisible to it.
- **Timing.** Submitted 10:45:04, container up 10:45:12 (8 s), probe ran at 10:46:01; "Worked for 1m 9s". Model
  shown: **GPT-6.2 Sol**.
- **Machine.** A container (`systemd-detect-virt`: `container-other`, PID 1 is `tail`) on a VM (`hypervisor` flag,
  kernel 6.18.64, no `/dev/kvm`). Debian 13, user `agent` (uid 1000), **no sudo**. `nproc` 5, but cgroup **v2**
  `cpu.max` is `400000 100000`, a 4-CPU quota; `memory.max` 16 GiB of 18 GB; no swap. Intel Xeon Platinum 8573C.
  Overlay root 32 GB (30 GB free).
- **Bench probes.** cgroup v2 `cpu.max`/`cpu.stat` (with `nr_throttled`) and steal are readable; **no PSI**
  (`/proc/pressure` absent), as on E2B. Disk write 730 MB/s with `fdatasync`; sha256 over 1 KB ~737 K/s per core.
  ctl's sampler reads all of this as it does today.
- **The agent runs in the box.** `codex` (pid 588) runs inside the container and executes commands through
  `codex-linux-sandbox` + `bwrap`, next to `cloud-agent-*` helpers (log, browser, MCP) and `sites-preview` (the HTTP
  preview server). Listening ports: 9001, 1040, 8085, and 8001 on localhost. There is **no `~/.codex/sessions`**:
  the rollout is not on disk where the local CLI keeps it, so the history shipper has nothing to tail.
- **Docker.** Docker 29.9.2 is already running, **rootless** (`rootlesskit` + `slirp4netns`); `docker run alpine:3`
  worked with no setup.
- **SSH.** `openssh-server` is installed (`/usr/sbin/sshd`) and not running; how the web UI's "Set up SSH" reaches it
  is still unknown.
- **Network.** Egress through `http://proxy:8080` (`HTTP(S)_PROXY`, with a `NO_PROXY` list). The tunnel got `403`
  from the proxy: the default environment blocks it, as Claude's does.
- **Persistence.** The heartbeat started but could not report, so survival after the task ends is not measured.

#### Phase 0 results: custom environments vs the defaults (2026-12-02)

The question: were the limits above (tunnel blocked, nothing listed) only those of the web UI's default
environments? Mostly yes for the network, no for the rest.

- **Same environments everywhere.** Claude's environments are account objects shared by the desktop Code tab,
  claude.ai/code, `claude --cloud`, mobile and scheduled tasks [D]. The desktop app creates them with the same dialog
  as the web, so nothing differs by surface. The CLI only picks the default (`/remote-env`), and `--environment`
  takes only self-hosted `ccpool_` ids [D]. Codex is the same: environments live in the account and are made on the
  web or in the desktop app, and the CLI only uses them by id [D].
- **Claude, network Full [T].** A new environment `agentbox-probe-full` (network Full, a setup script, no repo) reached
  the quick tunnel from both the setup script and the session. The two take different egress paths: setup-script
  requests left from rotating GCP addresses (`34.x`), while the agent's commands went through Anthropic's proxy
  (`160.79.106.x`). Limited plus an allowlist entry for the hub's domain should work too [D]; a quick tunnel's
  changing name makes Full the only practical choice for a laptop hub.
- **Claude setup script [T].** It runs as root before the session, with the environment's network. A first session
  in a new environment ran it twice (two VMs at the same moment: one builds the cache, one serves the session), and a
  daemon it started with `setsid nohup` was still alive in the session VM. A second session in the same environment
  booted from the cache: uptime 5 s, the setup script did **not** run, and no daemon was running. So the setup
  script can install the guest kit into the cached filesystem, but it cannot be what starts it: ctl must be started
  by a SessionStart hook from the repo (user-level hooks don't reach the cloud [D]) or by the first command.
- **The agent still judges [T].** In the Full environment the agent (it switched itself from Fable 5.2 to Opus 4.8,
  citing safeguards) refused a probe that POSTed process and env data plus a detached heartbeat, and ran a fixed-body
  reachability check instead. It then found the setup script's heartbeat in `ps`, called it a disguised beacon and
  offered to kill it. The guest kit must be in the repo or the environment, named plainly, and say what it is.
- **Claude "Remote Control" environments [T, UI only].** The desktop New environment dialog has a second tab,
  *Remote Control*: run `claude remote-control` in a folder on any computer and that folder shows in the picker
  next to the cloud environments (the account already has one, `marketing`). It is on Pro/Max/Ultra [D], unlike
  self-hosted environments. A box running `claude remote-control` would let the owner pick an agentbox box from the
  claude.ai or desktop picker, which is the Tier C runner shape without Team/Enterprise (§4.4). Not run yet.
- **Codex environment [T].** A Codex environment needs a repository (GitHub or GitLab connected to ChatGPT first).
  Creating one for `agentbox-test-repo` started a *setup chat*: an agent read the repo, ran its tests and Playwright,
  and wrote an install script and a "start skill" into a draft that the owner reviews and publishes (2 min). The
  environment id is `ccarenv_…`; it took a page reload to show in the picker. Settings: all public internet on/off,
  package-manager domains, extra domains, **SSH access (on by default)**, HTTP preview ports, HTTP secrets, env vars,
  who can use it.
- **The Codex CLI cannot see any of it [T].** Both the installed `codex` 0.160.1 and the ChatGPT app's bundled
  0.171.0-alpha.13 answer "no cloud environments are available for this workspace" to `codex cloud exec`, and
  `codex cloud list --json` stays empty, while logged in to the same Pro account. The new environments (`ccarenv_`
  ids, chats at `chatgpt.com/local/<uuid>`) are not the legacy cloud tasks the CLI talks to. Tier A for Codex has no
  supported surface today.
- **SSH is real `exec` [T].** The chat prints `ssh -o 'ProxyCommand=codex tcp-tunnel --environment-id %n'
  agent@ccarenv_b64_<id>` and a host fingerprint. `tcp-tunnel --environment-id` exists only in the ChatGPT app's
  bundled CLI (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`), not in 0.160.1. From the host it
  connected in 3 s with `BatchMode`, the host key matched, and arbitrary commands ran as `agent`. So the hub can
  exec in a Codex VM and `ssh -L` into it, exactly as the Hetzner provider does over its ControlMaster: Tier B for
  Codex needs no outbound ctl mode, and a thin Codex provider (no create/destroy, exec + forwards over this SSH)
  becomes possible.
- **Inside the repo environment [T].** The agent loop is not in the VM here: the only codex process is `codex
  exec-server --remote https://codex-cloud-environments.chatgpt.com/api --environment-id ccarenv_…` (a tool executor,
  like Claude's `process_api`), and `~/.codex` holds `auth.json`, `config.toml`, `plugins`, `skills`, no sessions. So
  still no rollout to tail. `sshd` runs from `/run/codex-ssh/sshd_config`. Root overlay 63 GB (60 GB free), 4-CPU
  quota and 16 GiB as before, no PSI.
- **Previews [T].** `python3 -m http.server 6080` became `https://<id>--6080--preview.chatgpt.site`, which answers
  `401` without the owner's ChatGPT session: a browser-only link, not something the hub can poll. The hub reaches
  in-VM ports over SSH instead.
- **Egress [T].** The chat reports "an enforced unrestricted network policy"; `https://example.com` returns 200, but
  `*.trycloudflare.com` still gets `403 Your request was blocked`. Quick tunnels are denylisted even at full access,
  so a Codex guest needs a hub on a named domain (or no hub call at all: the host pulls over SSH).
- **The agent still judges [T].** It ran the diagnostics and the preview server, replaced the POST body with a fixed
  string, and declined to start the detached heartbeat. The lifetime log was started over SSH instead.

#### Phase 0 results: still open

- **Codex:** how long a VM lives past 11 minutes. Measured: the chat's VM ran without a pause for at least 11
  minutes after its task ended (same hostname, a 20 s in-VM log with no gaps from 12:22:47 to 12:31:47, reached
  again over SSH in 2 s) [T]. Also open: whether any API lists `ccarenv_` chats
  (the ChatGPT web app's own backend calls, not a documented API); whether a new chat can be started without the web
  UI; whether the SSH host stays reachable after the chat's VM is reclaimed.
- **Cursor:** no account; not measured.
- **Claude:** whether a repo SessionStart hook starts a daemon on every resume; a box as a Remote Control
  environment. Measured: an idle session VM paused about 4 minutes after its last turn (the setup-script heartbeat's
  last beat was 12:14:12 after a turn that ended around 12:10) [T].

### Phase 1: watch (M)

- The `(vendor-sessions)` domain, adapters for cursor (API) and codex (CLI), claude for launched-by-us sessions.
- `GET /api/v1/vendor-sessions`, `agentbox vendor ls`, a "Vendor cloud" section on the hub Boxes page, deep links.
- `agentbox cursor login` + the key in `agentbox credentials`.

**Verify:** a Cursor agent and a Codex task started in the vendors' UIs show in the hub within 30 s with the right
status and link; unit tests on the status mapping with recorded payloads.

### Phase 2: launch and land (M)

- `POST /api/v1/vendor-sessions {vendor, repo, ref, prompt, environmentId?}`; CLI `agentbox vendor run <vendor>
  "<task>"`; the web New box modal gets a "Vendor cloud" target.
- Diff and PR: the adapter's `diff`/PR feeds the workspace timeline (a vendor session can be a task's executor, so
  the manager can hand a task to a vendor VM). `agentbox vendor apply <id>` lands the diff locally (`codex cloud
  apply`, `claude --teleport`, Cursor artifacts).
- Tray: a section for vendor sessions (update `../agentbox-tray` and its CLAUDE.md in the same change).

**Verify:** one task per vendor launched from the hub ends as a PR on `agentbox-test-repo` that the timeline shows.

### Phase 3: guest kit (L)

- ctl outbound mode (only if Phase 0 says it is needed), per-session enrollment tokens, `provider: <vendor>-cloud`
  registrations with no lifecycle caps.
- `agentbox vendor kit <vendor>` snippets; `agentbox.yaml` services, history shipper, resource sampler, live
  status in the guest. VNC through Codex previews if Phase 0 found it works.

**Verify:** the same `examples/` project with services runs its services in a box and in each vendor VM, and the
vendor session's transcript and tokens show in `agentbox sessions`.

### Phase 4: bench (M)

- Placements in `BENCH_PROVIDERS`, size detection in the guest, lab targets in `bench-lab-matrix.ts`, the "managed
  agent VM" group on `/bench` and the hub Benchmarks page.

**Verify:** a lab run produces boot, turn and resource rows for each vendor; the public page shows them only if
decision 3 allows it.

### Phase 5: runner (L, only with the plan tiers)

- Service-agent rows for the Claude self-hosted runner, the Grok Build worker and (optionally) an OpenAI Agents API
  `self_hosted` environment; credentials in `agentbox credentials`; one box per session.

**Verify:** a session started in claude.ai (or Grok Build) runs in a docker box and a Hetzner box, with VNC, the
relay's `gh`, a checkpoint and bench rows.

## 6. Decisions for the owner

1. **Plan tiers.** Answered (owner, 2026-12-02): Claude **Ultra** and ChatGPT **Pro**, no Cursor. Claude
   self-hosted environments need Team/Enterprise and Grok Build pools need Enterprise, so **Phase 5 is dropped**
   as written. A box running `claude remote-control` (a Remote Control environment, on Ultra) may bring it back for
   Claude; see "custom environments" in the Phase 0 results.
   The OpenAI Agents API `self_hosted` route needs an API key, not the Pro login, and stays in the backlog. Codex VMs
   on Pro are 4 vCPU / 16 GiB / 32 GiB [D]. Cursor stays in the design but is not built or measured until there is
   an account.
2. **Naming.** `cursor` or `grok-build` for the vendor id and bench row, given the 2026-11-30 rename.
3. **Public bench rows.** Publish vendor rows on agent-box.sh/bench, or keep them lab-only? Check each vendor's
   terms on publishing performance comparisons first.
4. **Tier B vs C.** If decision 1 says yes for a vendor, skip its guest kit and go straight to the runner.

## 7. Risks

- **Moving targets.** Codex cloud is `[EXPERIMENTAL]` in its own help [T], Claude self-hosted and the Cursor API are
  beta, Cursor just renamed. Adapters parse defensively and fail to "unknown status", never crash the list.
- **Vendor VM is not ours.** Anything the guest kit puts there (enrollment token, hub URL) is visible to the vendor
  and to the agent. Box-scoped tokens only, revoked when the session ends.
- **Hub reachability.** Tier B needs a public hub URL on the vendor's allowlist; a laptop hub without a tunnel gets
  Tier A only.
- **Subscription automation.** Launching through `claude --cloud` / `codex cloud exec` from the hub uses the user's
  own CLI login on their own machine, same as a manager session; no token is copied out of the CLI.
- **Rate limits.** Cursor stream is 20/min: the adapter polls `GET /v1/agents` and opens streams only for a session
  a user is viewing.

## 8. Backlog

| Item | Why not now |
|---|---|
| Codex list on a control box (PC forwards it) | needs the host-detection push path; local hub first |
| A thin codex provider over its SSH | Phase 0 showed SSH is real `exec` [T]; needs the bundled CLI's `tcp-tunnel --environment-id` and a way to start a chat without the web UI first |
| Claude Managed Agents (API-key product) | a different product from Claude Code cloud; revisit if asked |
| Vendor sessions in the agentbox-status plugin | after the tray section lands |
