#!/usr/bin/env node
// Daytona v2 Phase 0 live PoC (docs/plans/daytona-v2-plan.md, section 8).
//
// Measures what the v2 migration relies on and has not been measured yet, then
// deletes every sandbox, snapshot, image and volume it made (also on Ctrl-C).
// Not shipped: it lives in scripts/ and is not part of the package build.
//
//   DAYTONA_API_KEY=... node packages/sandbox-daytona/scripts/v2-poc.mjs
//
// Env:
//   DAYTONA_API_KEY      required
//   DAYTONA_JWT_TOKEN    optional, with DAYTONA_PROJECT_ID: also probes JWT auth
//   POC_IMAGE            registry image to boot (default: the published GHCR box
//                        image for this checkout's docker context, via tsx)
//   POC_REGION           region for the main box (default earth)
//   POC_POLL_SECONDS     how long to poll the preview link (default 300)
//   POC_FULL_BUILD=0     skip buildFromContext of the full Dockerfile.box
//   POC_SKIP_BUCKET=1    skip the bucket-volume share check
//   POC_OUT              findings JSON path (default ./daytona-v2-poc-<run>.json)
//   POC_SDK_ENTRY        path to an SDK 2.x root entry (default: auto-install 2.12.0)
//
// Needs Node >= 22.15 (SDK 2.x), ssh on PATH, and network access to GHCR.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SDK_VERSION = '2.12.0';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const run = `poc${Date.now().toString(36)}`;
const LABELS = { 'agentbox.poc': run };
const REGION = process.env.POC_REGION || 'earth';
const POLL_SECONDS = Number(process.env.POC_POLL_SECONDS || 300);
const OUT = process.env.POC_OUT || resolve(`daytona-v2-poc-${run}.json`);

const findings = [];
const created = { sandboxes: [], snapshots: [], images: [], volumes: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

function errInfo(e) {
  if (!e) return null;
  return {
    class: e.constructor?.name,
    message: String(e.message ?? e).slice(0, 400),
    code: e.code,
    statusCode: e.statusCode,
  };
}

async function step(id, title, fn) {
  log(`BEGIN ${id} ${title}`);
  const t0 = Date.now();
  const row = { id, title, ok: false, ms: 0, value: null, error: null };
  try {
    row.value = (await fn()) ?? null;
    row.ok = true;
  } catch (e) {
    row.error = errInfo(e);
  }
  row.ms = Date.now() - t0;
  findings.push(row);
  log(`END   ${id} ${row.ok ? 'ok' : 'FAIL'} ${row.ms}ms`, row.ok ? '' : row.error?.message);
  return row;
}

function nodeOk() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  return maj > 22 || (maj === 22 && min >= 15);
}

async function loadSdk() {
  if (process.env.POC_SDK_ENTRY)
    return await import(pathToFileURL(resolve(process.env.POC_SDK_ENTRY)).href);
  try {
    // The root module's Daytona carries the platforms as .v0 / .v2; the
    // './v2' subpath exports no Daytona class.
    const m = await import('@daytona/sdk');
    if (m.Daytona && 'v2' in m.Daytona.prototype) return m;
  } catch {
    // the repo still pins SDK 0.x, which has no ./v2 export
  }
  const dir = join(tmpdir(), `agentbox-daytona-poc-sdk-${SDK_VERSION}`);
  const entry = join(dir, 'node_modules/@daytona/sdk/dist/esm/index.js');
  if (!existsSync(entry)) {
    mkdirSync(dir, { recursive: true });
    log(`installing @daytona/sdk@${SDK_VERSION} into ${dir}`);
    const r = spawnSync(
      'npm',
      ['install', '--no-save', '--ignore-scripts', '--prefix', dir, `@daytona/sdk@${SDK_VERSION}`],
      { stdio: 'inherit' },
    );
    if (r.status !== 0) throw new Error('npm install of the Daytona SDK failed');
  }
  return await import(pathToFileURL(entry).href);
}

function resolveImageRef() {
  if (process.env.POC_IMAGE) return process.env.POC_IMAGE;
  const tsx = join(repoRoot, 'node_modules/.bin/tsx');
  const r = spawnSync(
    tsx,
    [
      '-e',
      "import('./src/prepared-state.ts').then(async m => console.log(await m.computeDockerBaseSha()))",
    ],
    { cwd: join(repoRoot, 'packages/sandbox-daytona'), encoding: 'utf8' },
  );
  const sha = (r.stdout || '').trim().split('\n').pop();
  if (!/^[0-9a-f]{64}$/.test(sha ?? '')) {
    throw new Error(`could not compute the docker context sha; set POC_IMAGE (${r.stderr})`);
  }
  return `ghcr.io/madarco/agentbox/box:sha-${sha.slice(0, 16)}`;
}

async function sh(sb, cmd, opts = {}) {
  const r = await sb.process.run(cmd, { timeoutSeconds: 300, ...opts });
  return {
    exit: r.exitCode,
    reason: r.reason,
    out: (r.stdout ?? '').trim(),
    err: (r.stderr ?? '').trim(),
  };
}

function ssh(sb, token, remoteArgs, extra = []) {
  const host = sb.sshGatewayHost;
  const port = String(sb.sshGatewayPort ?? 2222);
  const r = spawnSync(
    'ssh',
    [
      '-p',
      port,
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
      '-o',
      'LogLevel=ERROR',
      '-o',
      'ConnectTimeout=20',
      ...extra,
      `${sb.id}#${token}@${host}`,
      ...remoteArgs,
    ],
    { encoding: 'utf8', timeout: 90_000, input: '' },
  );
  return { status: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

async function fetchStatus(url, headers = {}) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
    return res.status;
  } catch (e) {
    return `error: ${e.message}`;
  }
}

async function stateOf(daytona, id) {
  const sb = await daytona.get(id);
  return sb.state;
}

async function createBox(daytona, image, extra = {}) {
  const sb = await daytona.create(image, {
    region: REGION,
    persistent: true,
    user: 'vscode',
    labels: LABELS,
    resources: { cpu: 2, memory: 4, disk: 20 },
    env: { DAYTONA_DOCKER_START: 'off', AGENTBOX_POC: run },
    lifecyclePolicy: {
      timeoutSeconds: 3600,
      onTimeout: 'pause',
      idleExpirySeconds: 1800,
      onIdleTimeout: 'pause',
      wakeOnRequest: false,
    },
    waitSeconds: 600,
    ...extra,
  });
  created.sandboxes.push(sb.id);
  return sb;
}

function boxFacts(sb) {
  return {
    id: sb.id,
    region: sb.region,
    user: sb.user,
    persistent: sb.persistent,
    cpu: sb.cpu,
    cpuMax: sb.cpuMax,
    memory: sb.memory,
    disk: sb.disk,
    sshGatewayHost: sb.sshGatewayHost,
    sshGatewayPort: sb.sshGatewayPort,
    lifecyclePolicy: sb.lifecyclePolicy,
  };
}

async function cleanup(daytona) {
  if (!daytona) return;
  log('cleanup: deleting everything this run made');
  const ids = new Set(created.sandboxes);
  try {
    for await (const sb of daytona.searchIter({ labels: LABELS })) ids.add(sb.id);
  } catch (e) {
    log('cleanup: label search failed', e.message);
  }
  for (const id of ids) {
    try {
      await daytona.delete(id, { timeoutSeconds: 180 });
    } catch (e) {
      if (e.constructor?.name !== 'NotFoundError') log(`cleanup: sandbox ${id}`, e.message);
    }
  }
  for (const id of created.snapshots) {
    try {
      await daytona.snapshots.delete(id);
    } catch (e) {
      log(`cleanup: snapshot ${id}`, e.message);
    }
  }
  for (const id of created.images) {
    try {
      await daytona.images.delete(id);
    } catch (e) {
      log(`cleanup: image ${id}`, e.message);
    }
  }
  for (const id of created.volumes) {
    for (let i = 0; i < 10; i++) {
      try {
        await daytona.volumes.delete(id);
        break;
      } catch (e) {
        // a volume is deletable only after its sandboxes are gone
        if (i === 9) log(`cleanup: volume ${id}`, e.message);
        else await sleep(6000);
      }
    }
  }
  log('cleanup: done', JSON.stringify(created));
}

let reported = false;
function report() {
  if (reported) return;
  reported = true;
  const cell = (v) =>
    String(v ?? '')
      .replace(/\|/g, '\\|')
      .replace(/\n/g, ' ')
      .slice(0, 300);
  const lines = [
    `## Daytona v2 PoC findings (${run}, SDK ${SDK_VERSION}, region ${REGION})`,
    '',
    '| id | check | ok | ms | result |',
    '|---|---|---|---|---|',
  ];
  for (const f of findings) {
    const result = f.ok ? JSON.stringify(f.value) : `${f.error?.class}: ${f.error?.message}`;
    lines.push(
      `| ${f.id} | ${cell(f.title)} | ${f.ok ? 'yes' : 'NO'} | ${f.ms} | ${cell(result)} |`,
    );
  }
  writeFileSync(
    OUT,
    JSON.stringify({ run, sdk: SDK_VERSION, region: REGION, findings, created }, null, 2),
  );
  console.log(lines.join('\n'));
  console.log(`\nFull JSON: ${OUT}`);
}

async function main() {
  if (!process.env.DAYTONA_API_KEY) throw new Error('DAYTONA_API_KEY is not set');
  if (!nodeOk()) throw new Error(`Node ${process.versions.node} < 22.15 (SDK 2.x requirement)`);
  const sdk = await loadSdk();
  const daytona = new sdk.Daytona({ apiKey: process.env.DAYTONA_API_KEY }).v2;
  let interrupted = false;
  process.on('SIGINT', async () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    log('SIGINT: cleaning up (Ctrl-C again to abort cleanup)');
    await cleanup(daytona);
    report();
    process.exit(130);
  });

  try {
    await phases(sdk, daytona);
  } finally {
    await cleanup(daytona);
    report();
  }
}

async function phases(sdk, daytona) {
  // P10: auth, permissions, error shapes
  let orgId;
  await step('P10a', 'API key permissions (currentApiKey)', async () => {
    const k = await daytona.currentApiKey();
    orgId = k.context?.orgId;
    return { project: k.context?.projectName, permissions: k.projectPermissions };
  });
  await step('P10b', 'organization limits', async () => await daytona.getLimits());
  if (process.env.DAYTONA_JWT_TOKEN) {
    await step('P10c', 'JWT + projectId auth works', async () => {
      const d = new sdk.Daytona({
        jwtToken: process.env.DAYTONA_JWT_TOKEN,
        projectId: process.env.DAYTONA_PROJECT_ID,
      }).v2;
      const page = await d.list({ limit: 1 });
      return { items: page.items?.length };
    });
  }
  await step('P10d', 'error shape of get(unknown id)', async () => {
    try {
      await daytona.get('sbx_doesnotexist00000');
      return 'no error';
    } catch (e) {
      return errInfo(e);
    }
  });
  await step('P8a', 'region price multipliers (REST, read:billing)', async () => {
    if (!orgId) throw new Error('no org id from currentApiKey');
    const res = await fetch(`https://api.daytona.com/orgs/${orgId}/billing/region-multipliers`, {
      headers: { Authorization: `Bearer ${process.env.DAYTONA_API_KEY}` },
    });
    return { status: res.status, body: (await res.text()).slice(0, 600) };
  });

  // P1: base image from GHCR
  const ref = resolveImageRef();
  let image;
  await step('P1a', `images.pull ${ref}`, async () => {
    image = await daytona.images.pull(ref, { name: `agentbox-poc-base-${run}`, region: REGION });
    created.images.push(image.id);
    if (image.status !== 'ready')
      image = await daytona.images.get(image.id, { wait: 'ready', timeoutSeconds: 1800 });
    return {
      id: image.id,
      status: image.status,
      region: image.region,
      availableIn: image.availableIn,
    };
  });
  if (!image) return;

  let sb;
  await step(
    'P1b',
    `create persistent box from the pulled image, user vscode, region ${REGION}`,
    async () => {
      sb = await createBox(daytona, image.id);
      return boxFacts(sb);
    },
  );
  if (!sb) return;

  await step('P1c', 'exec identity, sudo, image ENV, guest facts', async () => {
    const q = async (c) => (await sh(sb, c)).out;
    return {
      whoami: await q('whoami'),
      id: await q('id'),
      home: await q('echo $HOME'),
      cwd: await q('pwd'),
      sudo: await sh(sb, 'sudo -n true && echo sudo-ok'),
      sudoMode: await q('stat -c %A "$(command -v sudo)"'),
      imageEnv: await q('echo "BROWSER=$BROWSER DISPLAY=$DISPLAY COLORTERM=$COLORTERM"'),
      kernel: await q('uname -r'),
      os: await q('. /etc/os-release && echo "$PRETTY_NAME"'),
      nproc: await q('nproc'),
      mem: await q('free -m | awk "/Mem:/{print \\$2}"'),
      disk: await q('df -h / | tail -1'),
    };
  });
  await step('P1d', 'process.run: stdout/stderr split, cwd, env, exit code', async () => {
    const r = await sh(sb, 'echo out; echo err >&2; echo "$FOO"; pwd; exit 3', {
      cwd: '/tmp',
      env: { FOO: 'bar' },
    });
    return r;
  });

  // P2: docker in docker
  await step(
    'P2a',
    'docker status with DAYTONA_DOCKER_START=off, /var/lib/docker state',
    async () => {
      const st = await sb.docker.status();
      return {
        state: st.state,
        owner: st.owner,
        reason: st.reason,
        varLibDocker: (await sh(sb, 'sudo -n ls -A /var/lib/docker | wc -l')).out,
      };
    },
  );
  await step(
    'P2b',
    'agentbox-dockerd-start, then docker run as root-owned and non-root',
    async () => {
      const start = await sh(sb, 'sudo -n /usr/local/bin/agentbox-dockerd-start', {
        timeoutSeconds: 180,
      });
      const wait = await sh(
        sb,
        'for i in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done; docker info --format "{{.Driver}}"',
      );
      const hello = await sh(sb, 'docker run --rm hello-world | head -3', { timeoutSeconds: 300 });
      const nonroot = await sh(sb, 'docker run --rm --user 1000:1000 alpine id', {
        timeoutSeconds: 300,
      });
      return {
        start: start.exit,
        startErr: start.err.slice(-300),
        driver: wait.out,
        hello,
        nonroot,
      };
    },
  );
  await step('P2c', 'docker with DAYTONA_DOCKER_START unset (auto mode)', async () => {
    const auto = await createBox(daytona, image.id, {
      env: { AGENTBOX_POC: run },
      resources: { cpu: 1, memory: 2, disk: 10 },
    });
    try {
      const st = await auto.docker.waitUntilReady({ timeoutSeconds: 120 }).catch((e) => errInfo(e));
      const run1 = await sh(auto, 'docker run --rm --user 1000:1000 alpine id', {
        timeoutSeconds: 300,
      });
      return { status: st, nonroot: run1 };
    } finally {
      await daytona.delete(auto.id, { timeoutSeconds: 180 }).catch(() => {});
    }
  });

  // markers for the pause/stop/capture checks
  await sh(sb, 'echo disk-marker > ~/poc-disk-marker; echo shm-marker > /dev/shm/poc-shm-marker');
  await sh(sb, 'setsid nohup sleep 86400 >/dev/null 2>&1 & echo $! > ~/poc-sleep.pid');
  await sh(
    sb,
    'cd /tmp && setsid nohup python3 -m http.server 8788 >/tmp/poc-http.log 2>&1 & sleep 2; curl -s -o /dev/null -w "%{http_code}" localhost:8788',
  );

  // P11: access tokens and SSH
  let sshTok;
  await step('P11a', 'SSH access token: one-shot exec, -tt PTY, token API surface', async () => {
    sb = await daytona.get(sb.id);
    const t = await sb.createAccessToken({ operations: ['ssh'], ports: [], ttlSeconds: 900 });
    sshTok = t.accessToken;
    const once = ssh(sb, sshTok, ['whoami; pwd; echo "TERM=$TERM"']);
    const pty = ssh(sb, sshTok, ['tty; whoami'], ['-tt']);
    const tokenMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(sb)).filter((n) =>
      /token|revoke|access/i.test(n),
    );
    return { expiresAt: t.expiresAt, once, pty, tokenMethods };
  });

  // P4: preview link from this host (the hub's position)
  let preview;
  await step('P4a', 'ports.previewLink(8788): url, token expiry, auth behaviour', async () => {
    preview = await sb.ports.previewLink(8788);
    return {
      url: preview.url,
      expiresAt: preview.expiresAt ?? null,
      withToken: await fetchStatus(preview.url, { 'x-daytona-preview-token': preview.token }),
      withoutToken: await fetchStatus(preview.url),
    };
  });
  await step('P4b', 'signedPreviewLink works without headers', async () => {
    const s = await sb.ports.signedPreviewLink(8788, { expiresInSeconds: 600 });
    return { expiresAt: s.expiresAt, status: await fetchStatus(s.url) };
  });
  if (preview) {
    await step(
      'P4c',
      `poll the preview link every 250ms for ${POLL_SECONDS}s; idle timer movement`,
      async () => {
        const before = (await daytona.get(sb.id)).lifecyclePolicy;
        const counts = {};
        const end = Date.now() + POLL_SECONDS * 1000;
        while (Date.now() < end) {
          const s = await fetchStatus(preview.url, { 'x-daytona-preview-token': preview.token });
          counts[s] = (counts[s] ?? 0) + 1;
          await sleep(250);
        }
        const after = (await daytona.get(sb.id)).lifecyclePolicy;
        return {
          counts,
          lastActivityBefore: before?.lastActivityAt,
          lastActivityAfter: after?.lastActivityAt,
          lastActivitySource: after?.lastActivitySource,
          idleTimeoutAt: after?.idleTimeoutAt,
        };
      },
    );
  }

  // P7: lifecycle policy
  await step(
    'P7a',
    'resetIdleTimer and updateLifecyclePolicy re-anchor (86400, then 172800)',
    async () => {
      const reset = await sb.resetIdleTimer();
      const day = await sb.updateLifecyclePolicy({ timeoutSeconds: 86400, onTimeout: 'pause' });
      let twoDays;
      try {
        twoDays = await sb.updateLifecyclePolicy({ timeoutSeconds: 172800, onTimeout: 'pause' });
      } catch (e) {
        twoDays = errInfo(e);
      }
      return { reset, day, twoDays };
    },
  );
  await step('P7b', 'default lifecycle when none is sent (persistent box)', async () => {
    const d = await createBox(daytona, image.id, {
      lifecyclePolicy: undefined,
      resources: { cpu: 1, memory: 2, disk: 10 },
    });
    try {
      return (await daytona.get(d.id)).lifecyclePolicy;
    } finally {
      await daytona.delete(d.id, { timeoutSeconds: 180 }).catch(() => {});
    }
  });

  // P4/P7: pause, poking a paused box, resume
  await step(
    'P7c',
    'pause; preview hit and SSH while paused (wakeOnRequest:false); resume',
    async () => {
      const tPause = Date.now();
      await sb.pause({ timeoutSeconds: 300 });
      const pauseMs = Date.now() - tPause;
      const hit = preview
        ? await fetchStatus(preview.url, { 'x-daytona-preview-token': preview.token })
        : null;
      await sleep(5000);
      const afterPreview = await stateOf(daytona, sb.id);
      const sshPaused = sshTok ? ssh(sb, sshTok, ['true']) : null;
      await sleep(5000);
      const afterSsh = await stateOf(daytona, sb.id);
      const tResume = Date.now();
      if (afterSsh !== 'started') await sb.resume({ timeoutSeconds: 300 });
      const resumeMs = Date.now() - tResume;
      sb = await daytona.get(sb.id);
      const link2 = await sb.ports.previewLink(8788);
      return {
        pauseMs,
        previewWhilePaused: hit,
        stateAfterPreview: afterPreview,
        sshWhilePaused: sshPaused?.status,
        stateAfterSsh: afterSsh,
        resumeMs,
        sleepAlive: (await sh(sb, 'kill -0 "$(cat ~/poc-sleep.pid)" && echo alive || echo gone'))
          .out,
        shm: (await sh(sb, 'cat /dev/shm/poc-shm-marker 2>/dev/null || echo gone')).out,
        httpServer: (await sh(sb, 'curl -s -o /dev/null -w "%{http_code}" localhost:8788')).out,
        previewUrlStable: preview ? link2.url === preview.url : null,
        previewTokenStable: preview ? link2.token === preview.token : null,
      };
    },
  );

  // P3: capture image (live), boot it at another size
  let captured;
  await step('P3a', 'captureImage on a running box (no stop)', async () => {
    let img;
    try {
      img = await sb.captureImage({ name: `agentbox-poc-cap-${run}` });
    } catch (e) {
      const live = errInfo(e);
      await sb.stop({ timeoutSeconds: 300 });
      img = await sb.captureImage({ name: `agentbox-poc-cap-${run}` });
      img.liveError = live;
    }
    created.images.push(img.id);
    captured = await daytona.images.get(img.id, { wait: 'ready', timeoutSeconds: 1800 });
    return {
      id: captured.id,
      status: captured.status,
      region: captured.region,
      liveError: img.liveError ?? null,
    };
  });
  if (captured) {
    await step('P3b', 'boot the captured image at 1 cpu / 2 GiB / 10 GiB; markers', async () => {
      const c = await createBox(daytona, captured.id, {
        resources: { cpu: 1, memory: 2, disk: 10 },
      });
      try {
        return {
          ...boxFacts(c),
          diskMarker: (await sh(c, 'cat ~/poc-disk-marker 2>/dev/null || echo gone')).out,
          sudo: (await sh(c, 'sudo -n true && echo ok')).out,
        };
      } finally {
        await daytona.delete(c.id, { timeoutSeconds: 180 }).catch(() => {});
      }
    });
    await step('P8b', 'boot the captured image in region eu', async () => {
      const c = await createBox(daytona, captured.id, {
        region: 'eu',
        resources: { cpu: 1, memory: 2, disk: 10 },
      });
      try {
        return { region: c.region };
      } finally {
        await daytona.delete(c.id, { timeoutSeconds: 180 }).catch(() => {});
      }
    });
  }

  // stop/start keeps disk, drops memory
  await step('P7d', 'stop then start: disk kept, memory dropped', async () => {
    if ((await stateOf(daytona, sb.id)) !== 'stopped') await sb.stop({ timeoutSeconds: 300 });
    const t = Date.now();
    await sb.start({ timeoutSeconds: 300 });
    return {
      startMs: Date.now() - t,
      disk: (await sh(sb, 'cat ~/poc-disk-marker 2>/dev/null || echo gone')).out,
      shm: (await sh(sb, 'cat /dev/shm/poc-shm-marker 2>/dev/null || echo gone')).out,
    };
  });

  // P6: memory snapshot (record only)
  await step('P6a', 'createSnapshot (memory) and restore with createFromSnapshot', async () => {
    await sh(sb, 'setsid nohup sleep 86400 >/dev/null 2>&1 & echo $! > ~/poc-sleep2.pid');
    let snap = await sb.createSnapshot(`agentbox-poc-snap-${run}`);
    created.snapshots.push(snap.id);
    snap = await daytona.snapshots.get(snap.id, { wait: 'ready', timeoutSeconds: 1800 });
    const t = Date.now();
    const r = await daytona.createFromSnapshot(snap.id, { labels: LABELS, waitSeconds: 600 });
    created.sandboxes.push(r.id);
    return {
      snapshot: { id: snap.id, status: snap.status },
      restoreMs: Date.now() - t,
      restoredRegion: r.region,
      sleepAlive: (await sh(r, 'kill -0 "$(cat ~/poc-sleep2.pid)" && echo alive || echo gone')).out,
      envBoxId: (await sh(r, 'echo $AGENTBOX_POC')).out,
    };
  });
  await step('P6b', 'snapshots.list (needs read:snapshots)', async () => {
    const page = await daytona.snapshots.list({ limit: 5 });
    return { count: page.items?.length };
  });

  // P5: volumes
  await step('P5a', 'disk volume attached: is pause refused?', async () => {
    const vol = await daytona.volumes.create({
      name: `agentbox-poc-vol-${run}`,
      type: 'disk',
      sizeGib: 1,
    });
    created.volumes.push(vol.id ?? vol.name);
    const v = await createBox(daytona, image.id, {
      resources: { cpu: 1, memory: 2, disk: 10 },
      volumes: [{ volumeId: vol.id ?? vol.name, mountPath: '/home/vscode/.poc-vol' }],
    });
    try {
      const mounted = (await sh(v, 'test -d ~/.poc-vol && echo mounted || echo missing')).out;
      let pause;
      try {
        await v.pause({ timeoutSeconds: 120 });
        pause = 'paused (doc claim wrong)';
      } catch (e) {
        pause = errInfo(e);
      }
      return { mounted, pause };
    } finally {
      await daytona.delete(v.id, { timeoutSeconds: 180 }).catch(() => {});
    }
  });
  if (process.env.POC_SKIP_BUCKET !== '1') {
    await step(
      'P5b',
      'managed bucket volume: a write in one box is visible live in another',
      async () => {
        const vol = await daytona.volumes.create({
          name: `agentbox-poc-bkt-${run}`,
          type: 'bucket',
        });
        created.volumes.push(vol.id ?? vol.name);
        const mount = [{ volumeId: vol.id ?? vol.name, mountPath: '/home/vscode/.poc-bkt' }];
        const small = { resources: { cpu: 1, memory: 2, disk: 10 }, volumes: mount };
        const a = await createBox(daytona, image.id, small);
        const b = await createBox(daytona, image.id, small);
        try {
          await sh(a, `echo ${run} > ~/.poc-bkt/shared.txt && sync`);
          let seen = 'missing';
          for (let i = 0; i < 12 && seen !== run; i++) {
            await sleep(5000);
            seen = (await sh(b, 'cat ~/.poc-bkt/shared.txt 2>/dev/null || echo missing')).out;
          }
          return { seenInOther: seen === run };
        } finally {
          await daytona.delete(a.id, { timeoutSeconds: 180 }).catch(() => {});
          await daytona.delete(b.id, { timeoutSeconds: 180 }).catch(() => {});
        }
      },
    );
  }

  // P3: build from the full docker context (the fallback when GHCR lacks the tag)
  if (process.env.POC_FULL_BUILD !== '0') {
    await step(
      'P3c',
      'images.buildFromContext of Dockerfile.box (runtime docker context)',
      async () => {
        const ctx = join(repoRoot, 'apps/cli/runtime/docker');
        if (!existsSync(join(ctx, 'Dockerfile.box')))
          throw new Error(`no staged context at ${ctx}; run pnpm build first`);
        const img = await daytona.images.buildFromContext(ctx, {
          dockerfile: 'Dockerfile.box',
          name: `agentbox-poc-build-${run}`,
          region: REGION,
          timeoutSeconds: 3600,
        });
        created.images.push(img.id);
        const ready = await daytona.images.get(img.id, { wait: 'ready', timeoutSeconds: 3600 });
        return { id: ready.id, status: ready.status, error: ready.error ?? null };
      },
    );
  }
  await step(
    'P3d',
    'buildFromContext with FROM <GHCR ref> + one RUN (seed-layer shape)',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agentbox-poc-ctx-'));
      try {
        writeFileSync(
          join(dir, 'Dockerfile'),
          `FROM ${ref}\nUSER root\nRUN echo ${run} > /etc/agentbox-poc\nUSER vscode\n`,
        );
        const img = await daytona.images.buildFromContext(dir, {
          name: `agentbox-poc-seed-${run}`,
          region: REGION,
          timeoutSeconds: 3600,
        });
        created.images.push(img.id);
        const ready = await daytona.images.get(img.id, { wait: 'ready', timeoutSeconds: 3600 });
        return { id: ready.id, status: ready.status, error: ready.error ?? null };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

main().catch((e) => {
  console.error('fatal:', e?.message ?? e);
  report();
  process.exitCode = 1;
});
