/**
 * `agentbox hub login` / `hub logout` / `hub devices` — enrolling this PC on a
 * remote hub with its own revocable token (multi-PC Phase 1b), instead of copying
 * the hub-wide shared secrets in `control-plane.env` onto every machine.
 *
 * `login` is a device-code flow: the hub opens a short code, the person approves
 * it on the hub's Devices page (signed in as themselves), and the poll
 * here receives the token once. It lands in `~/.agentbox/control-plane/device.json`
 * (0600), which the CLI and the relay read wherever they used the shared keys.
 * A local single-PC hub needs none of this.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { Command } from 'commander';
import { log, note, spinner } from '@clack/prompts';
import { getMachineId, getMachineLabel, loadEffectiveConfig } from '@agentbox/config';
import {
  applyDeviceCredentialEnv,
  deviceCredentialFor,
  deviceTokenFor,
  normalizeHubUrl,
  readDeviceCredential,
  removeDeviceCredential,
  sharedKeyMayGoTo,
  writeDeviceCredential,
} from '@agentbox/sandbox-core';
import { openInBrowser } from '../control-plane/ensure-repo-installed.js';
import { handleLifecycleError } from './_errors.js';
import type { HubApiClientOptions } from '../control-plane/hub-contract-client.js';
import { hubUnauthorizedHint } from '../control-plane/unauthorized-hint.js';

async function configuredHubUrl(): Promise<string> {
  const cfg = await loadEffectiveConfig(process.cwd()).catch(() => null);
  return normalizeHubUrl(cfg?.effective.relay.controlPlaneUrl ?? '');
}

/**
 * Point this machine at `url` and make the running local hub (whose relay is
 * this PC's side of host-reach) pick up the new credential.
 */
async function adoptHub(url: string): Promise<void> {
  process.env.AGENTBOX_CONTROL_PLANE_URL = url;
  // The env this process hands a respawned local hub: drop whatever shared
  // secret it loaded for another hub, then present the device token.
  delete process.env.AGENTBOX_HUB_API_KEY;
  delete process.env.AGENTBOX_RELAY_ADMIN_TOKEN;
  applyDeviceCredentialEnv(process.env, url);
  const { applyControlPlaneUrl, reloadLocalHubForStore } = await import('./control-plane.js');
  const { machineControlPlaneUrl } = await import('../control-plane/hub-selection.js');
  if ((await machineControlPlaneUrl()) === url) await reloadLocalHubForStore();
  else await applyControlPlaneUrl(url);
}

/**
 * `hub login`'s argument: a registered hub's name, a URL, or (absent) the hub
 * the command is pointed at. Null when none can be told.
 */
async function loginHubUrl(arg: string | undefined): Promise<string | null> {
  if (arg && !/^https?:\/\//i.test(arg)) {
    const { knownHubs } = await import('../control-plane/hub-selection.js');
    const hub = (await knownHubs()).find((h) => h.name === arg);
    if (!hub) throw new Error(`no hub named ${arg}; see \`agentbox hub ls\``);
    return hub.url;
  }
  const url = normalizeHubUrl(arg ?? (await configuredHubUrl()));
  return url || null;
}

/**
 * After a login: a hub already registered (other than the machine's control
 * box) is only enrolled, so `hub add` + `hub login` never moves the machine.
 * A new hub is registered and becomes the machine's control box, as before.
 */
async function recordLoggedInHub(url: string, name: string | undefined): Promise<void> {
  const { findHubByUrl, registerHub } = await import('@agentbox/sandbox-core');
  const { machineControlPlaneUrl } = await import('../control-plane/hub-selection.js');
  const known = findHubByUrl(url);
  const machine = await machineControlPlaneUrl();
  try {
    const hub = registerHub(url, name ?? known?.name);
    if (!known) log.info(`Registered the hub as ${hub.name} (rename: agentbox hub rename).`);
  } catch (err) {
    log.warn(`Could not register the hub: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (known && machine && machine !== url) return;
  await adoptHub(url);
}

/** Best-effort: an enrolled PC never fails over the hub's default identity. */
async function offerGitIdentity(url: string, token: string): Promise<void> {
  try {
    const { offerOwnGitIdentity, describeOwnGitIdentityOffer } =
      await import('../control-plane/hub-git-identity.js');
    const line = describeOwnGitIdentityOffer(await offerOwnGitIdentity({ url, bearer: token }));
    if (line) log.info(line);
  } catch {
    /* the hub's default identity is a convenience; the login already succeeded */
  }
}

interface LoginOpts {
  browser?: boolean;
  name?: string;
}

/**
 * What `hub login` asks for. Each person approves their own computer, signed in
 * as themselves (an owner or admin may approve anyone's), so it names no role.
 */
export function approvalNote(link: string, userCode: string, label: string): string {
  return (
    `Approve this computer on the hub's Devices page, signed in as yourself:\n\n` +
    `  ${link}\n\n` +
    `Code: ${userCode}   (${label})\n\n` +
    'Check the code matches before approving. The link works from any machine.'
  );
}

const loginSub = new Command('login')
  .description('Enroll this computer on a remote hub with its own revocable token')
  .argument(
    '[hub]',
    "a hub's name from `agentbox hub ls`, or its URL (default: the hub this command is pointed at)",
  )
  .option('--name <name>', 'the name to register a new hub under (default: remote, or its host)')
  .option('--no-browser', 'only print the approval link (open it on any machine)')
  .action(async (urlArg: string | undefined, opts: LoginOpts) => {
    try {
      const url = await loginHubUrl(urlArg);
      if (!url) {
        log.error('Pass the hub URL: agentbox hub login https://hub.example.com');
        process.exitCode = 64;
        return;
      }
      const deviceId = getMachineId();
      const label = getMachineLabel();
      const { hubApiClient, hubCall } = await contract();
      const client = hubApiClient(url);
      const started = await hubCall(
        client.devices.code({
          deviceId,
          label,
          // A re-login presents the current token, so the owner sees the code really
          // comes from the enrolled computer rather than from someone claiming its id.
          currentToken: deviceTokenFor(url) || undefined,
        }),
      );
      if (!started.ok && started.status === 503) {
        log.error(
          `${url} does not enroll devices. A local hub needs no login; a deployed or exposed hub ` +
            'needs this CLI version or newer.',
        );
        process.exitCode = 1;
        return;
      }
      if (!started.ok) {
        log.error(
          `Could not start enrollment (${String(started.status)}): ${started.message || 'unexpected answer'}`,
        );
        process.exitCode = 1;
        return;
      }
      const { deviceCode, userCode, verificationPath, expiresIn, interval } = started.data;
      const link = `${url}${verificationPath}`;
      note(approvalNote(link, userCode, label), 'Device login');
      if (opts.browser !== false) openInBrowser(link);

      const s = spinner();
      s.start('waiting for approval');
      const deadline = Date.now() + expiresIn * 1000;
      const waitMs = Math.max(1, interval) * 1000;
      while (Date.now() < deadline) {
        await delay(waitMs);
        const polled = await hubCall(client.devices.token({ deviceCode })).catch(() => null);
        if (!polled) continue; // a network blip; keep waiting until the code expires
        if (polled.ok && polled.data.token) {
          const { token, device } = polled.data;
          s.stop('approved');
          const path = writeDeviceCredential({
            hubUrl: url,
            deviceId: device.id,
            label: device.label,
            token,
            enrolledAt: new Date().toISOString(),
          });
          await recordLoggedInHub(url, opts.name);
          log.success(
            `This computer is enrolled on ${url} as ${device.label}. Token saved to ${path}.`,
          );
          await offerGitIdentity(url, token);
          return;
        }
        const code = polled.ok ? undefined : polled.code;
        if (code === 'authorization_pending') continue;
        // A proxy 502, a 429 or any answer without an enrollment verdict is not
        // the end of the code; keep polling until it expires.
        if (code !== 'access_denied' && code !== 'expired_token') continue;
        s.stop(code === 'access_denied' ? 'denied' : 'expired');
        log.error(
          code === 'access_denied'
            ? 'The hub denied this computer.'
            : 'The code expired or the hub restarted. Run `agentbox hub login` again.',
        );
        process.exitCode = 1;
        return;
      }
      s.stop('expired');
      log.error('Nobody approved the code in time. Run `agentbox hub login` again.');
      process.exitCode = 1;
    } catch (err) {
      handleLifecycleError(err);
    }
  });

/** Revoke this computer's token on the hub that issued it; best effort, says what happened. */
export async function revokeDeviceToken(cred: {
  hubUrl: string;
  token: string;
  deviceId: string;
  label: string;
}): Promise<void> {
  const { hubApiClient, hubCall } = await contract();
  const res = await hubCall(
    hubApiClient(cred.hubUrl, { token: cred.token }).devices.revoke({ id: cred.deviceId }),
  ).catch((err: unknown) => ({
    ok: false as const,
    status: 0,
    code: '',
    message: String(err),
  }));
  if (res.ok) log.success(`Revoked ${cred.label} on ${cred.hubUrl}.`);
  else if (res.status === 401) log.info('The hub had already revoked this token.');
  else {
    log.warn(
      `Could not reach ${cred.hubUrl} to revoke the token (${res.message || String(res.status)}). ` +
        "Revoke it from the hub's Devices page.",
    );
  }
}

const logoutSub = new Command('logout')
  .description("Revoke this computer's device token on the hub and forget it here")
  .argument(
    '[hub]',
    "a hub's name from `agentbox hub ls`, or its URL (default: the hub this command is pointed at)",
  )
  .action(async (hubArg: string | undefined) => {
    try {
      const url = await loginHubUrl(hubArg);
      const cred = url ? deviceCredentialFor(url) : readDeviceCredential();
      if (!cred) {
        log.info('This computer is not enrolled on a hub (no device token).');
        return;
      }
      await revokeDeviceToken(cred);
      removeDeviceCredential(undefined, cred.hubUrl);
      const { machineControlPlaneUrl } = await import('../control-plane/hub-selection.js');
      if ((await machineControlPlaneUrl()) === cred.hubUrl) {
        delete process.env.AGENTBOX_HUB_API_KEY;
        delete process.env.AGENTBOX_RELAY_ADMIN_TOKEN;
        const { reloadLocalHubForStore } = await import('./control-plane.js');
        await reloadLocalHubForStore();
      }
      log.info(`Forgot the device token for ${cred.hubUrl}. The hub stays registered.`);
    } catch (err) {
      handleLifecycleError(err);
    }
  });

/** The hub `/api/v1` target + Bearer the rest of the CLI uses. */
async function target(): Promise<{
  url: string;
  token: string;
  mode: 'local' | 'remote';
  onThisMachine: boolean;
}> {
  const { resolveHubTarget } = await import('./hub.js');
  const t = await resolveHubTarget();
  lastTarget = { url: t.url, mode: t.mode };
  return { url: t.url, token: t.token, mode: t.mode, onThisMachine: t.onThisMachine };
}
let lastTarget: { url: string; mode: 'local' | 'remote' } | undefined;

/**
 * The credentials for an owner action (approve, deny, revoke or rename another
 * device): the API key plus the admin token, which the machine that ran
 * `agentbox hub setup` / `hub expose` holds in its control-plane env file.
 * That machine may also be enrolled itself, and its device token (the target's
 * Bearer then) is refused on these routes, so the shared API key replaces it.
 * Any other machine sends its usual Bearer and gets the owner hint on a 403.
 */
async function ownerTarget(): Promise<{ url: string; token: string; adminToken?: string }> {
  const t = await target();
  if (t.mode !== 'remote') return { url: t.url, token: t.token };
  const { ownerCredentialsFor } = await import('../control-plane/owner-credentials.js');
  const { machineControlPlaneUrl } = await import('../control-plane/hub-selection.js');
  // The owner keys go only to the hub they were issued for: with `--hub` naming
  // another hub, an issuer-less file falls back to the machine's own hub.
  const mayGo =
    t.onThisMachine || sharedKeyMayGoTo(t.url, { legacyUrl: await machineControlPlaneUrl() });
  const owner = mayGo ? ownerCredentialsFor(t.url, { onThisMachine: t.onThisMachine }) : null;
  return owner
    ? { url: t.url, token: owner.apiKey, adminToken: owner.adminToken }
    : { url: t.url, token: t.token };
}

/** The contract's client, loaded when a command needs it. */
const contract = () => import('../control-plane/hub-contract-client.js');

function ownerOptions(t: { token: string; adminToken?: string }): HubApiClientOptions {
  return {
    token: t.token,
    ...(t.adminToken ? { adminToken: t.adminToken } : {}),
  };
}

/** A 403 on an owner action: say where it can be done instead. */
interface Refusal {
  status: number;
  message: string;
}

function failOwner(res: Refusal, what: string): void {
  fail(res);
  if (res.status === 403) {
    log.info(
      `To ${what}, sign in to the hub's web UI and use its Devices page, or run this on the ` +
        'machine that ran `agentbox hub setup` (it holds the admin token).',
    );
  }
}

function fail({ status, message }: Refusal): void {
  log.error(`${message || 'request failed'} (${String(status)})`);
  if (status === 401) log.info(hubUnauthorizedHint(lastTarget?.url, lastTarget?.mode ?? 'remote'));
  process.exitCode = 1;
}

const devicesListSub = new Command('list')
  .description('List the devices enrolled on the hub')
  .option('--json', 'print JSON')
  .action(async (opts: { json?: boolean }) => {
    try {
      const t = await target();
      const { hubApiClient, hubCall } = await contract();
      const res = await hubCall(hubApiClient(t.url, { token: t.token }).devices.list());
      if (!res.ok) return fail(res);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
        return;
      }
      if (res.data.devices.length === 0) {
        log.info('No device is enrolled. Run `agentbox hub login <url>` on a computer to add it.');
        return;
      }
      for (const d of res.data.devices) {
        const state = d.revokedAt
          ? `revoked ${d.revokedAt}`
          : d.lastSeenAt
            ? `seen ${d.lastSeenAt}`
            : 'never used';
        const me = d.id === res.data.current ? '  (this computer)' : '';
        const owner = d.user ? `  owner ${d.user.name}` : '';
        process.stdout.write(`${d.id}  ${d.label}  ${state}${owner}${me}\n`);
      }
    } catch (err) {
      handleLifecycleError(err);
    }
  });

const devicesApproveSub = new Command('approve')
  .description(
    'Approve an enrollment code (needs the admin token, held by the machine that ran `hub setup`)',
  )
  .argument('<code>', 'the XXXX-XXXX code `hub login` printed')
  .action(async (code: string) => {
    try {
      const t = await ownerTarget();
      const { hubApiClient, hubCall } = await contract();
      const res = await hubCall(
        hubApiClient(t.url, ownerOptions(t)).devices.approve({ userCode: code }),
      );
      if (!res.ok) return failOwner(res, `approve ${code}`);
      log.success(`Approved ${res.data.device.label} (${res.data.device.id}).`);
    } catch (err) {
      handleLifecycleError(err);
    }
  });

const devicesRevokeSub = new Command('revoke')
  .description('Revoke a device: its next request to the hub is refused')
  .argument('<id>', 'the device id (`agentbox hub devices list`)')
  .action(async (id: string) => {
    try {
      const t = await ownerTarget();
      const { hubApiClient, hubCall } = await contract();
      const res = await hubCall(hubApiClient(t.url, ownerOptions(t)).devices.revoke({ id }));
      if (!res.ok) return failOwner(res, `revoke ${id}`);
      log.success(`Revoked ${id}.`);
    } catch (err) {
      handleLifecycleError(err);
    }
  });

const devicesRenameSub = new Command('rename')
  .description('Rename a device')
  .argument('<id>', 'the device id')
  .argument('<label>', 'the new name')
  .action(async (id: string, label: string) => {
    try {
      const t = await ownerTarget();
      const { hubApiClient, hubCall } = await contract();
      const res = await hubCall(hubApiClient(t.url, ownerOptions(t)).devices.rename({ id, label }));
      if (!res.ok) return failOwner(res, `rename ${id}`);
      log.success(`Renamed ${id} to ${label}.`);
    } catch (err) {
      handleLifecycleError(err);
    }
  });

const devicesCmd = new Command('devices')
  .description('The computers enrolled on the hub (`agentbox hub login`)')
  .addCommand(devicesListSub, { isDefault: true })
  .addCommand(devicesApproveSub)
  .addCommand(devicesRevokeSub)
  .addCommand(devicesRenameSub);

interface GitIdentityOpts {
  name?: string;
  email?: string;
  fromGit?: boolean;
  clear?: boolean;
}

/** The identity flags as a write: undefined = only read. Throws on a half-given pair. */
export function gitIdentityWrite(
  opts: GitIdentityOpts,
  readGit: () => { name: string; email: string } | undefined,
): { name: string; email: string } | null | undefined {
  const given = [opts.name !== undefined || opts.email !== undefined, opts.fromGit, opts.clear];
  if (given.filter(Boolean).length > 1) {
    throw new Error('give --name with --email, --from-git, or --clear: one of them');
  }
  if (opts.clear) return null;
  if (opts.fromGit) {
    const id = readGit();
    if (!id) throw new Error("this computer's git config has no user.name and user.email");
    return id;
  }
  if (opts.name === undefined && opts.email === undefined) return undefined;
  if (!opts.name?.trim() || !opts.email?.trim()) throw new Error('give both --name and --email');
  return { name: opts.name.trim(), email: opts.email.trim() };
}

const gitIdentitySub = new Command('git-identity')
  .description(
    'Show or set the identity your boxes commit as, on a hub with users (your own, not the hub default)',
  )
  .option('--name <name>', 'set your commit name (with --email)')
  .option('--email <email>', 'set your commit email (with --name)')
  .option('--from-git', "set it from this computer's global git user.name/user.email")
  .option(
    '--clear',
    'clear it: your boxes then commit as your name with your GitHub noreply address',
  )
  .action(async (opts: GitIdentityOpts) => {
    try {
      const { ownGitIdentity, readGlobalGitIdentity } =
        await import('../control-plane/hub-git-identity.js');
      const write = gitIdentityWrite(opts, readGlobalGitIdentity);
      const { resolveHubApiTarget } = await import('./control-plane.js');
      const target = await resolveHubApiTarget(undefined);
      if (!target) {
        process.exitCode = 1;
        return;
      }
      const r = await ownGitIdentity({ url: target.url, bearer: target.apiKey }, write);
      if (!r.ok) {
        log.error(
          r.status === 404
            ? "This hub has no user accounts: its default commit identity is on the hub's Settings page."
            : r.status === 401
              ? 'This computer reaches the hub as no person (the shared API key): set your identity on your profile page on the hub, or enroll this computer with `agentbox hub login`.'
              : `The hub answered ${String(r.status)}.`,
        );
        process.exitCode = 1;
        return;
      }
      if (write !== undefined)
        log.success(write ? 'commit identity set' : 'commit identity cleared');
      // An older hub answers `identity` only: no word on what resolves then.
      if (r.effective) {
        log.info(
          `Your boxes commit as ${r.effective.name} <${r.effective.email}> (${r.effective.source}).`,
        );
      } else if (r.identity) {
        log.info(`Your commit identity: ${r.identity.name} <${r.identity.email}>.`);
      } else if (r.effective === null) {
        log.warn(
          'Nothing resolves for you: set one with `agentbox hub git-identity --name <name> --email <email>`, or your boxes cannot be created.',
        );
      }
    } catch (err) {
      handleLifecycleError(err);
    }
  });

interface SignInLinkOpts {
  ttl?: string;
  redirect?: string;
  json?: boolean;
}

/** The link to open: the hub's own full URL when it knows one, else this target's address. */
export function signInLinkUrl(hubUrl: string, data: { url?: string; path: string }): string {
  return data.url ?? `${hubUrl.replace(/\/+$/, '')}${data.path}`;
}

const signInLinkSub = new Command('sign-in-link')
  .description(
    'Mint a one-time sign-in link for a hub member (a testing aid; needs hub.signInLinks on the hub and its admin token)',
  )
  .argument('<user>', "the member's email or user id")
  .option('--ttl <minutes>', 'how long the link works (default 10, at most 60)')
  .option('--redirect <path>', 'the hub page to land on after signing in (default /)')
  .option('--json', 'print JSON')
  .action(async (user: string, opts: SignInLinkOpts) => {
    try {
      const ttlMinutes = opts.ttl === undefined ? undefined : Number(opts.ttl);
      if (ttlMinutes !== undefined && !Number.isInteger(ttlMinutes)) {
        log.error('--ttl takes a whole number of minutes');
        process.exitCode = 64;
        return;
      }
      const t = await ownerTarget();
      const { hubApiClient, hubCall } = await contract();
      const res = await hubCall(
        hubApiClient(t.url, ownerOptions(t)).iam.signInLink({
          user,
          ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
          ...(opts.redirect ? { redirect: opts.redirect } : {}),
        }),
      );
      if (!res.ok) {
        fail(res);
        if (res.status === 404 && /sign-in links are off/i.test(res.message)) {
          log.info(
            "Turn them on where the hub runs: `agentbox config set hub.signInLinks true --global` on the hub's machine, or `agentbox hub update --sign-in-links` for a control box.",
          );
        } else if (res.status === 403) {
          log.info(
            'Run this on the machine that ran `agentbox hub setup` / `hub expose`: it holds the admin token.',
          );
        }
        return;
      }
      const url = signInLinkUrl(t.url, res.data);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ ...res.data, url }, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${url}\n`);
      process.stderr.write(
        `Signs in ${res.data.user.email} once, until ${res.data.expiresAt}. Anyone holding it can use it.\n`,
      );
    } catch (err) {
      handleLifecycleError(err);
    }
  });

export const hubDeviceSubcommands = [
  loginSub,
  logoutSub,
  gitIdentitySub,
  devicesCmd,
  signInLinkSub,
] as const;
