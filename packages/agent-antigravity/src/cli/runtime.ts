/**
 * Antigravity's docker bindings and its sign-in.
 *
 * The sign-in is always the passthrough: `agy login --no-browser` prints a
 * Google URL and waits for a pasted code, and the first run then shows Google's
 * terms in agy's own TUI. Both need the user's terminal.
 */
import type { EffectiveConfig, UserConfig } from '@agentbox/config';
import {
  applySkipPermissions,
  confirm,
  imageProgress,
  log,
  spinner,
  type AgentRuntime,
  type SignInResult,
  type SkipPermissionsRule,
} from '@agentbox/cli-kit';
import { ensureImage, type BoxRecord } from '@agentbox/sandbox-docker';
import { agentConfigVolume } from '@agentbox/core';
import {
  AntigravitySessionError,
  captureAntigravityLoginToBackup,
  antigravitySessionInfo,
  buildAntigravityAttachArgv,
  buildAntigravityLoginRunArgv,
  ensureAntigravityInstalled,
  ensureAntigravityVolume,
  runInteractiveAntigravityLogin,
  SHARED_ANTIGRAVITY_VOLUME,
  SHARED_VOLUME_MARKER,
  startAntigravitySession,
} from '../docker-sync.js';
import { antigravityLoginBinding } from './login-binding.js';
import { antigravityAccountIdentity } from './account-identity.js';
import { antigravityAuthAvailable, antigravityHostCredAvailable } from './host-creds.js';

/** agy's "never prompt" flag; `--mode` and `--sandbox` are the user's own choice of the same surface. */
const SKIP_PERMISSIONS_RULE: SkipPermissionsRule = {
  flag: '--dangerously-skip-permissions',
  conflictingArgs: ['--dangerously-skip-permissions', '--mode', '--sandbox'],
};

/** `--remote-control` ahead of the user's args when `antigravity.remoteControl` is on, once. */
export function withRemoteControl(args: string[], cfg: EffectiveConfig): string[] {
  const add = remoteControlArgs(cfg).filter((f) => !args.includes(f));
  return add.length > 0 ? [...add, ...args] : args;
}

function remoteControlArgs(cfg: EffectiveConfig): string[] {
  return cfg.antigravity?.['remoteControl'] === true ? [REMOTE_CONTROL_FLAG] : [];
}

export const REMOTE_CONTROL_FLAG = '--remote-control';

async function signInToAntigravity(
  image: string,
  extraArgs: string[],
  opts: { volume?: string } = {},
): Promise<SignInResult> {
  if (!process.stdin.isTTY) {
    return {
      ok: false,
      error:
        'Antigravity can only be signed in from a terminal (agy waits for a code pasted from your browser). Run `agentbox antigravity login`, or set GEMINI_API_KEY with "modelProvider": "gemini" in ~/.gemini/antigravity-cli/settings.json.',
    };
  }
  log.info(
    'agy prints a Google sign-in URL: open it, sign in, and paste the code back here within 5 minutes.',
  );
  const { exitCode } = runInteractiveAntigravityLogin(
    buildAntigravityLoginRunArgv({
      volume: opts.volume ?? SHARED_ANTIGRAVITY_VOLUME,
      image,
      extraArgs,
    }),
  );
  return exitCode === 0
    ? { ok: true }
    : { ok: false, error: `\`agy login\` exited with code ${String(exitCode)}` };
}

/** Prepare the image and volume, then sign in. */
async function runLoginOffer(image: string): Promise<boolean> {
  const s = spinner();
  s.start('preparing sandbox image');
  const { ref: loginImage } = await ensureImage(image, {
    agents: ['antigravity'],
    onProgress: imageProgress(s),
  });
  s.message('preparing Antigravity config');
  await ensureAntigravityVolume(
    { volume: SHARED_ANTIGRAVITY_VOLUME },
    { syncFromHost: true, image: loginImage },
  );
  s.stop('image ready');
  const res = await signInToAntigravity(loginImage, []);
  if (!res.ok) {
    log.warn(
      'Antigravity login did not complete; continuing — run `agentbox antigravity login` to retry.',
    );
    return false;
  }
  return true;
}

const SIGN_IN_PROMPT = 'Sign in to Antigravity? (opens a Google sign-in URL to paste a code from)';
const SKIPPED =
  'Skipped sign-in — run `agentbox antigravity login`, or set GEMINI_API_KEY with "modelProvider": "gemini" in ~/.gemini/antigravity-cli/settings.json.';

/**
 * Prints `r:<id>` for the box's recorded conversation (ctl's pointer, a
 * transcript on disk). Else `c` only for a box whose ctl never kept a pointer
 * (no `-tracked` marker: an image from before the pointer) when `~/.gemini` is
 * not the shared volume and holds a conversation. With the marker, a missing
 * pointer means the user quit agy, so nothing is relaunched.
 */
export const AGY_RESUME_PROBE =
  'P="$HOME/.local/state/agentbox/antigravity-session"; id=$(cat "$P" 2>/dev/null); ' +
  'if [ -n "$id" ] && [ -s "$HOME/.gemini/antigravity-cli/brain/$id/.system_generated/logs/transcript.jsonl" ]; then printf "r:%s" "$id"; ' +
  `elif [ ! -e "$P-tracked" ] && [ ! -e "$HOME/.gemini/${SHARED_VOLUME_MARKER}" ] && [ -n "$(find "$HOME/.gemini/antigravity-cli/brain" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -1)" ]; then printf c; fi`;

export const antigravityRuntime: AgentRuntime = {
  hostCredStatus: async ({ image, env }) =>
    (await antigravityAuthAvailable(image, env)) ? { status: 'ok' } : { status: 'missing' },
  sharedVolume: SHARED_ANTIGRAVITY_VOLUME,
  SessionError: AntigravitySessionError,

  startSession: (o) =>
    startAntigravitySession({
      container: o.container,
      agyArgs: o.args,
      sessionName: o.sessionName,
    }),
  sessionInfo: (container, sessionName) => antigravitySessionInfo(container, sessionName),
  ensureInstalled: (container, o) => ensureAntigravityInstalled(container, o),
  ensureVolume: (target, o) =>
    ensureAntigravityVolume(target, {
      syncFromHost: o.syncFromHost,
      image: o.image,
      ...(o.account === undefined ? {} : { account: o.account }),
    }),
  // A named login's volume starts with no token (see ensureAntigravityVolume),
  // and `agentbox credentials add antigravity <name> --login` signs in there.
  supportsAccountLogin: true,
  accountIdentity: antigravityAccountIdentity,
  buildAttachArgv: (container, sessionName) => buildAntigravityAttachArgv(container, sessionName),

  resolveConfigVolume: (box: BoxRecord) => agentConfigVolume(box, 'antigravity'),
  createBoxConfig: (isolate) => ({ agentConfig: { antigravity: { isolate } } }),

  sessionNameOf: (cfg: EffectiveConfig) => cfg.antigravity.sessionName,
  isolateOf: (cfg: EffectiveConfig) => cfg.box.isolateAntigravityConfig,
  cliOverrides: ({ sessionName, skipPermissions, isolate, agentOptions }) => {
    const out: Partial<UserConfig> = {};
    const agy: NonNullable<UserConfig['antigravity']> = {};
    if (sessionName !== undefined) agy.sessionName = sessionName;
    if (skipPermissions !== undefined) agy.dangerouslySkipPermissions = skipPermissions;
    // `--remote-control` / `--no-remote-control`; absent leaves the setting alone.
    const rc = agentOptions?.['remoteControl'];
    if (typeof rc === 'boolean') agy.remoteControl = rc;
    if (Object.keys(agy).length > 0) out.antigravity = agy;
    if (isolate === true) out.box = { isolateAntigravityConfig: true };
    return out;
  },

  settingLaunchArgs: (cfg) => remoteControlArgs(cfg),
  remoteControlFlag: REMOTE_CONTROL_FLAG,

  skipPermissions: {
    flag: SKIP_PERMISSIONS_RULE.flag,
    effect: 'never prompt for approval',
    // Also where `antigravity.remoteControl` joins the launch: this is the one
    // hook every launch path (create, queue, restarts, the hub) runs with config.
    apply: (args, cfg) =>
      withRemoteControl(
        applySkipPermissions(
          args,
          SKIP_PERMISSIONS_RULE,
          cfg.antigravity.dangerouslySkipPermissions !== false,
        ),
        cfg,
      ),
  },

  async offerDockerLogin({ image, yes }) {
    if (!process.stdin.isTTY || yes) return;
    if (await antigravityAuthAvailable(image)) return;
    if (!(await confirm({ message: SIGN_IN_PROMPT, initialValue: true }))) {
      log.info(SKIPPED);
      return;
    }
    if (await runLoginOffer(image))
      log.success('Signed in to Antigravity — saved for future boxes.');
  },

  /**
   * Cloud boxes are seeded from the `~/.agentbox` backup (macOS has no token
   * file of its own), so after a docker-volume login the token is copied there.
   */
  async offerCloudLogin({ image, yes }) {
    if (!process.stdin.isTTY || yes) return;
    if (await antigravityHostCredAvailable()) return;
    if (!(await confirm({ message: SIGN_IN_PROMPT, initialValue: true }))) {
      log.info(SKIPPED);
      return;
    }
    if (!(await runLoginOffer(image))) return;
    const { copied } = await captureAntigravityLoginToBackup(SHARED_ANTIGRAVITY_VOLUME, image);
    if (copied) log.success('Signed in to Antigravity — saved for future boxes.');
    else log.warn('Antigravity login finished but no token was captured — sign in inside the box.');
  },

  signIn: (image, extraArgs, o) =>
    signInToAntigravity(image, extraArgs, o.volume === undefined ? {} : { volume: o.volume }),
  loginBinding: (o) => antigravityLoginBinding(o),
  loginNeedsTty: 'always',
  ensureInstalledOnCreate: true,

  resume: {
    /**
     * `-r <id>` for the conversation this box last reported (ctl's per-box
     * pointer, written by the `title` command), when agy kept a transcript of
     * it. `-c` (agy's most recent conversation) only for a box from before the
     * pointer, and only where `~/.gemini` is this box's own: on the shared
     * docker volume the most recent one may be another box's.
     */
    async resumeArgs(exec) {
      const out = await exec(AGY_RESUME_PROBE);
      if (out.startsWith('r:')) {
        const id = out.slice(2);
        return /^[0-9a-fA-F][0-9a-fA-F-]{7,}$/.test(id) ? ['-r', id] : null;
      }
      return out === 'c' ? ['-c'] : null;
    },
  },
};
