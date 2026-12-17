/**
 * OpenCode's docker bindings and its own sign-in code.
 *
 * See `../codex/runtime.ts` for why this is separate from `./command.ts`.
 * OpenCode's shape differs from the other two in three ways worth knowing: it
 * has no skip-permissions flag, no session resume, and its `auth login` is a
 * per-provider prompt TREE rather than one prompt — which is what
 * {@link signInToOpencode} is working around.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EffectiveConfig, UserConfig } from '@agentbox/config';
import { execa } from 'execa';
import {
  ensureImage,
  extractOpencodeCredentials,
  OPENCODE_CREDENTIALS_BACKUP_FILE,
  type BoxRecord,
} from '@agentbox/sandbox-docker';
import {
  buildOpencodeAttachArgv,
  buildOpencodeLoginRunArgv,
  ensureOpencodeInstalled,
  ensureOpencodeVolume,
  OPENCODE_FORWARDED_ENV_KEYS,
  OpencodeSessionError,
  opencodeSessionInfo,
  runInteractiveOpencodeLogin,
  SHARED_OPENCODE_VOLUME,
  startOpencodeSession,
} from '../docker-sync.js';
import { confirm, log, select, spinner, text } from '@agentbox/cli-kit';
import { opencodeLoginBinding } from './login-binding.js';
import { loginMethodOptions } from './login.js';
import { opencodeAuthAvailable } from './host-creds.js';
import { runGuidedLogin } from '@agentbox/cli-kit';
import { loadPtyBackend } from '@agentbox/cli-kit';
import { imageProgress } from '@agentbox/cli-kit';
import type { AgentRuntime, SignInResult } from '@agentbox/cli-kit';

/**
 * Run `opencode auth login` in a throwaway container against the shared
 * opencode-config volume — credentials persist there and seed every later box.
 * Interactive provider picker; `extraArgs` (e.g. `--provider anthropic`) are
 * forwarded verbatim.
 *
 * This is the legacy passthrough: it hands the terminal to opencode's own TUI.
 * See {@link signInToOpencode} for why that is no longer the default.
 */
async function runOpencodeLoginContainer(
  image: string,
  extraArgs: string[],
  volume: string = SHARED_OPENCODE_VOLUME,
): Promise<number> {
  const { exitCode } = runInteractiveOpencodeLogin(
    buildOpencodeLoginRunArgv({ volume, image, extraArgs }),
  );
  return exitCode;
}

/** The provider id already selected by a forwarded `-p` / `--provider[=id]`, if any. */
function forwardedProvider(extraArgs: string[]): string | null {
  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i] ?? '';
    if (a === '-p' || a === '--provider') return extraArgs[i + 1] ?? null;
    const eq = /^--provider=(.+)$/.exec(a);
    if (eq) return eq[1] ?? null;
  }
  return null;
}

/**
 * Sign in to OpenCode without giving the container's TUI the user's terminal (it
 * misbehaves on terminals whose keyboard protocol it mishandles — kitty's CSI-u).
 *
 * Guided mode is bounded by opencode's shape: `auth login` is a per-provider
 * prompt TREE, not one prompt. We skip its provider picker by asking for the id
 * on the host and passing `--provider` (opencode's own provider list comes from
 * models.dev, so we can't enumerate it without duplicating that registry), then
 * drive the two prompt shapes we recognize — "Enter your API key" and an OAuth
 * URL. Anything else (e.g. github-copilot's nested deployment-type select) is
 * reported as unsupported and falls back to the passthrough.
 */
async function signInToOpencode(
  image: string,
  extraArgs: string[],
  opts: { passthrough?: boolean; volume?: string } = {},
): Promise<SignInResult> {
  const volume = opts.volume ?? SHARED_OPENCODE_VOLUME;
  const passthrough = async (args: string[]): Promise<SignInResult> => {
    const exitCode = await runOpencodeLoginContainer(image, args, volume);
    return exitCode === 0
      ? { ok: true }
      : { ok: false, error: `\`opencode auth login\` exited with code ${String(exitCode)}` };
  };

  if (opts.passthrough === true || !(await loadPtyBackend())) return passthrough(extraArgs);

  let args = extraArgs;
  if (!forwardedProvider(args)) {
    if (!process.stdin.isTTY) return passthrough(args);
    const provider = (
      await text({
        message: 'Which provider? (id or name, e.g. anthropic, openai, github-copilot)',
        placeholder: "leave blank to use OpenCode's own picker",
      })
    ).trim();
    // No id → we can't skip the picker, so opencode must drive its own terminal.
    if (provider.length === 0) return passthrough(args);
    args = [...args, '--provider', provider];
  }

  // Killing the docker client (the runner giving up on a prompt, as on the method
  // select below, or Ctrl+C while waiting on the browser) leaves an `-it`
  // container running: remove it by name, on the way out of the process too.
  const guided = async (loginArgs: string[]) => {
    const containerName = `agentbox-opencode-login-${randomBytes(4).toString('hex')}`;
    const removeOnExit = (): void => {
      spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
    };
    process.once('exit', removeOnExit);
    try {
      return await runGuidedLogin('opencode', () =>
        opencodeLoginBinding({ image, extraArgs: loginArgs, containerName, volume }),
      );
    } finally {
      process.removeListener('exit', removeOnExit);
      await execa('docker', ['rm', '-f', containerName], { reject: false });
    }
  };
  let res = await guided(args);
  // A provider with several login methods (openai) opens a select first: ask
  // for the method here and run the login again with `--method`.
  const methods = loginMethodOptions(res.unsupported);
  if (methods) {
    if (!process.stdin.isTTY) return passthrough(args);
    args = [...args, '--method', await pickLoginMethod(methods)];
    res = await guided(args);
  }
  // A bad provider id fails the same way in the passthrough — report it instead
  // of re-running the login just to print the same error.
  if (res.unsupported?.startsWith('unknown provider')) {
    return { ok: false, error: `opencode: ${res.unsupported}` };
  }
  if (res.unsupported) {
    log.info(
      `Guided sign-in can't drive this provider (${res.unsupported}); using OpenCode's own prompts.`,
    );
    return passthrough(args);
  }
  return { ok: res.ok, error: res.error, cancelled: res.cancelled };
}

/**
 * The login method to pass as `--method`. A browser method redirects to a
 * localhost port inside the throwaway container, which the user's browser can't
 * reach, so it is left out when a headless (device code) one exists.
 */
async function pickLoginMethod(options: string[]): Promise<string> {
  const usable = options.some((o) => /\(headless\)/i.test(o))
    ? options.filter((o) => !/\(browser\)/i.test(o))
    : options;
  const only = usable.length === 1 ? usable[0] : undefined;
  if (only !== undefined) return only;
  return select({
    message: 'Which login method?',
    options: usable.map((o) => ({ value: o, label: o })),
  });
}

/** Shared by both first-run offers: prepare the image + volume, then sign in. */
async function runLoginOffer(image: string): Promise<boolean> {
  const s = spinner();
  s.start('preparing sandbox image');
  // The login container RUNS opencode, so it needs that agent's layer — the
  // base image is agentless. `ensureImage` returns the variant ref.
  const { ref: loginImage } = await ensureImage(image, {
    agents: ['opencode'],
    onProgress: imageProgress(s),
  });
  // Ensure the shared volume exists (and is vscode-writable) before the login
  // container writes auth.json into it.
  s.message('preparing opencode config');
  await ensureOpencodeVolume(
    { volume: SHARED_OPENCODE_VOLUME },
    { syncFromHost: true, image: loginImage },
  );
  s.stop('image ready');

  const res = await signInToOpencode(loginImage, []);
  if (!res.ok) {
    log.warn(
      'OpenCode login did not complete; continuing — run `agentbox opencode login` to retry.',
    );
    return false;
  }
  return true;
}

/** True when the cloud push has an opencode credential source on the host. */
async function cloudOpencodeCredAvailable(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  for (const k of OPENCODE_FORWARDED_ENV_KEYS) {
    if ((env[k] ?? '').length > 0) return true;
  }
  for (const p of [
    OPENCODE_CREDENTIALS_BACKUP_FILE,
    join(homedir(), '.local', 'share', 'opencode', 'auth.json'),
  ]) {
    try {
      await access(p);
      return true;
    } catch {
      /* not present */
    }
  }
  return false;
}

const SIGN_IN_PROMPT = 'Sign in to OpenCode? (pick a provider; saved and reused by every box)';
const SKIPPED = 'Skipped sign-in — opencode will prompt you to sign in inside the box.';

export const opencodeRuntime: AgentRuntime = {
  hostCredStatus: async ({ image, env }) =>
    (await opencodeAuthAvailable(image, env)) ? { status: 'ok' } : { status: 'missing' },
  sharedVolume: SHARED_OPENCODE_VOLUME,
  SessionError: OpencodeSessionError,

  startSession: (o) =>
    startOpencodeSession({
      container: o.container,
      opencodeArgs: o.args,
      sessionName: o.sessionName,
    }),
  sessionInfo: (container, sessionName) => opencodeSessionInfo(container, sessionName),
  ensureInstalled: (container, o) => ensureOpencodeInstalled(container, o),
  ensureVolume: (target, o) =>
    ensureOpencodeVolume(target, {
      syncFromHost: o.syncFromHost,
      image: o.image,
      ...(o.account === undefined ? {} : { account: o.account }),
    }),
  // A named login's volume starts with no `auth.json` (see ensureOpencodeVolume),
  // so it holds only the providers signed in to that account.
  supportsAccountLogin: true,
  buildAttachArgv: (container, sessionName) => buildOpencodeAttachArgv(container, sessionName),

  resolveConfigVolume: (box: BoxRecord) => box.opencodeConfigVolume,
  createBoxConfig: (isolate) => ({ opencodeConfig: { isolate } }),

  sessionNameOf: (cfg: EffectiveConfig) => cfg.opencode.sessionName,
  isolateOf: (cfg: EffectiveConfig) => cfg.box.isolateOpencodeConfig,
  cliOverrides: ({ sessionName, isolate }) => {
    const out: Partial<UserConfig> = {};
    // No `dangerouslySkipPermissions`: opencode has no such flag, so the command
    // never declares the option and the config key does not exist.
    if (sessionName !== undefined) out.opencode = { sessionName };
    if (isolate === true) out.box = { isolateOpencodeConfig: true };
    return out;
  },

  skipPermissions: null,

  async offerDockerLogin({ image, yes }) {
    if (!process.stdin.isTTY || yes) return;
    if (await opencodeAuthAvailable(image)) return;
    if (!(await confirm({ message: SIGN_IN_PROMPT, initialValue: true }))) {
      log.info(SKIPPED);
      return;
    }
    if (await runLoginOffer(image)) log.success('Signed in to OpenCode — saved for future boxes.');
  },

  /**
   * Cloud reads the host backup `~/.agentbox/opencode-credentials.json` (or the
   * host's real `~/.local/share/opencode/auth.json`); the docker login writes
   * only to the shared volume, so after a successful login we extract its
   * `auth.json` into the backup for the cloud push to seed.
   */
  async offerCloudLogin({ image, yes }) {
    if (!process.stdin.isTTY || yes) return;
    if (await cloudOpencodeCredAvailable()) return;
    if (!(await confirm({ message: SIGN_IN_PROMPT, initialValue: true }))) {
      log.info(SKIPPED);
      return;
    }
    if (!(await runLoginOffer(image))) return;
    const { copied } = await extractOpencodeCredentials(SHARED_OPENCODE_VOLUME, image);
    if (copied) log.success('Signed in to OpenCode — saved for future boxes.');
    else
      log.warn(
        'OpenCode login finished but no auth.json was captured — sign in inside the box if needed.',
      );
  },

  signIn: (image, extraArgs, o) => signInToOpencode(image, extraArgs, o),
  loginBinding: (o) => opencodeLoginBinding(o),
  // The provider picker always prompts, so there is no keystroke-free path.
  loginNeedsTty: 'always',
  ensureInstalledOnCreate: true,
};
