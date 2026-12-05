import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CTL_DAEMON_ENV_FILE,
  CTL_LAUNCHD_LABEL,
  CTL_LAUNCHD_PLIST,
  ctlLaunchdPlist,
  daemonEnvFile,
  launchCtlDaemon,
  reviveCtlDaemon,
  type CommandRunner,
} from '../src/daemon-launch.js';

describe('daemonEnvFile', () => {
  it('round-trips awkward values through sh, and drops what the daemon must not get', () => {
    const env = {
      AGENTBOX_RELAY_TOKEN: 'it\'s a $secret `x` \\ "q"',
      MULTI: 'line one\nline two',
      EMPTY: '',
      AGENTBOX_CLONE_URL: 'https://x-access-token:ghs_abc@github.com/o/r.git',
      'BASH_FUNC_f%%': '() { :; }',
      UNSET: undefined,
    };
    const text = daemonEnvFile(env);
    expect(text).not.toContain('ghs_abc');
    expect(text).not.toContain('BASH_FUNC');
    const dir = mkdtempSync(join(tmpdir(), 'ctl-env-'));
    try {
      const file = join(dir, 'env');
      writeFileSync(file, text);
      const out = execFileSync(
        '/bin/sh',
        ['-c', `. "${file}" && node -e 'process.stdout.write(JSON.stringify(process.env))'`],
        { env: { PATH: process.env.PATH }, encoding: 'utf8' },
      );
      const got = JSON.parse(out) as Record<string, string>;
      expect(got.AGENTBOX_RELAY_TOKEN).toBe(env.AGENTBOX_RELAY_TOKEN);
      expect(got.MULTI).toBe(env.MULTI);
      expect(got.EMPTY).toBe('');
      expect(got.AGENTBOX_CLONE_URL).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ctlLaunchdPlist', () => {
  it('sources the env file, then execs the daemon, restarting it only after a crash', () => {
    const plist = ctlLaunchdPlist({
      program: ['/usr/local/bin/node', '/usr/local/bin/agentbox-ctl', 'daemon'],
      envFile: '/run/agentbox/ctl-daemon.env',
      logFile: '/var/log/agentbox/ctl-daemon.log',
    });
    expect(plist).toContain(`<string>${CTL_LAUNCHD_LABEL}</string>`);
    const args = [...plist.matchAll(/^ {4}<string>(.*)<\/string>$/gm)].map((m) => m[1]);
    expect(args).toEqual([
      '/bin/sh',
      '-c',
      '. "$0" &amp;&amp; exec "$@"',
      '/run/agentbox/ctl-daemon.env',
      '/usr/local/bin/node',
      '/usr/local/bin/agentbox-ctl',
      'daemon',
    ]);
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toMatch(/<key>StandardErrorPath<\/key>\s*<string>\/var\/log\/agentbox/);
  });

  it.runIf(process.platform === 'darwin')('is a plist plutil accepts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctl-plist-'));
    try {
      const file = join(dir, 'p.plist');
      writeFileSync(
        file,
        ctlLaunchdPlist({ program: ['/n', '/c', 'daemon'], envFile: '/e', logFile: '/l' }),
      );
      expect(execFileSync('plutil', ['-lint', file], { encoding: 'utf8' })).toContain('OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A launchctl stand-in: `loaded` is the domain holding the job, `gui` whether the GUI domain exists. */
function fakeLaunchctl(state: { loaded: string | null; gui: boolean; bootstrapFails?: number }): {
  run: CommandRunner;
  calls: string[];
} {
  const calls: string[] = [];
  const run: CommandRunner = async (_cmd, args) => {
    calls.push(args.join(' '));
    const [verb, target] = args;
    if (verb === 'print') {
      if (target === 'gui/501') return state.gui ? 0 : 113;
      if (target?.endsWith(`/${CTL_LAUNCHD_LABEL}`)) {
        return state.loaded && target.startsWith(`${state.loaded}/`) ? 0 : 113;
      }
      return 113;
    }
    if (verb === 'bootout') {
      state.loaded = null;
      return 0;
    }
    if (verb === 'bootstrap') {
      if ((state.bootstrapFails ?? 0) > 0) {
        state.bootstrapFails = (state.bootstrapFails ?? 0) - 1;
        return 5;
      }
      state.loaded = target ?? null;
      return 0;
    }
    if (verb === 'kickstart') return state.loaded ? 0 : 113;
    return 1;
  };
  return { run, calls };
}

function base(state: Parameters<typeof fakeLaunchctl>[0]) {
  const l = fakeLaunchctl(state);
  const written: Record<string, { body: string; mode: number }> = {};
  let detached = 0;
  return {
    l,
    written,
    detachedCount: () => detached,
    opts: {
      platform: 'darwin' as NodeJS.Platform,
      run: l.run,
      uid: 501,
      program: ['/usr/local/bin/node', '/usr/local/bin/agentbox-ctl', 'daemon'],
      env: { AGENTBOX_BOX_ID: 'b1', PATH: '/usr/local/bin:/usr/bin:/bin' },
      logFile: '/var/log/agentbox/ctl-daemon.log',
      retryDelayMs: 0,
      writeFile: (path: string, body: string, mode: number) => {
        written[path] = { body, mode };
      },
      detached: () => {
        detached++;
      },
    },
  };
}

describe('launchCtlDaemon', () => {
  it('spawns detached on Linux and never calls launchctl', async () => {
    const b = base({ loaded: null, gui: true });
    expect(await launchCtlDaemon({ ...b.opts, platform: 'linux' })).toBe('detached');
    expect(b.detachedCount()).toBe(1);
    expect(b.l.calls).toEqual([]);
    expect(b.written).toEqual({});
  });

  it('on darwin writes the 0600 env file and plist, and bootstraps into the GUI domain', async () => {
    const b = base({ loaded: null, gui: true });
    expect(await launchCtlDaemon(b.opts)).toBe('launchd');
    expect(b.detachedCount()).toBe(0);
    expect(b.written[CTL_DAEMON_ENV_FILE]).toEqual({
      body: "export AGENTBOX_BOX_ID='b1'\nexport PATH='/usr/local/bin:/usr/bin:/bin'\n",
      mode: 0o600,
    });
    expect(b.written[CTL_LAUNCHD_PLIST]?.mode).toBe(0o644);
    expect(b.l.calls.at(-1)).toBe(`bootstrap gui/501 ${CTL_LAUNCHD_PLIST}`);
    expect(b.l.calls.some((c) => c.startsWith('bootout'))).toBe(false);
  });

  it('uses the background user domain without a GUI login', async () => {
    const b = base({ loaded: null, gui: false });
    expect(await launchCtlDaemon(b.opts)).toBe('launchd');
    expect(b.l.calls.at(-1)).toBe(`bootstrap user/501 ${CTL_LAUNCHD_PLIST}`);
  });

  it('boots out a job an earlier bootstrap left loaded, retrying a bootstrap that races it', async () => {
    const b = base({ loaded: 'gui/501', gui: true, bootstrapFails: 2 });
    expect(await launchCtlDaemon(b.opts)).toBe('launchd');
    expect(b.l.calls).toContain(`bootout gui/501/${CTL_LAUNCHD_LABEL}`);
    expect(b.l.calls.filter((c) => c.startsWith('bootstrap'))).toHaveLength(3);
  });

  it('falls back to the detached daemon when launchd refuses the job', async () => {
    const b = base({ loaded: null, gui: true, bootstrapFails: 99 });
    expect(await launchCtlDaemon(b.opts)).toBe('detached');
    expect(b.detachedCount()).toBe(1);
  });

  it('falls back to the detached daemon when the files cannot be written', async () => {
    const b = base({ loaded: null, gui: true });
    const r = await launchCtlDaemon({
      ...b.opts,
      writeFile: () => {
        throw new Error('EACCES');
      },
    });
    expect(r).toBe('detached');
    expect(b.l.calls).toEqual([]);
  });
});

describe('reviveCtlDaemon', () => {
  it('kickstarts a loaded launchd job instead of spawning a second daemon', async () => {
    const b = base({ loaded: 'gui/501', gui: true });
    expect(await reviveCtlDaemon(b.opts)).toBe('launchd');
    expect(b.l.calls.at(-1)).toBe(`kickstart gui/501/${CTL_LAUNCHD_LABEL}`);
    expect(b.detachedCount()).toBe(0);
  });

  it('spawns detached on darwin when no job is loaded, and always on Linux', async () => {
    const mac = base({ loaded: null, gui: true });
    expect(await reviveCtlDaemon(mac.opts)).toBe('detached');
    const linux = base({ loaded: 'gui/501', gui: true });
    expect(await reviveCtlDaemon({ ...linux.opts, platform: 'linux' })).toBe('detached');
    expect(linux.l.calls).toEqual([]);
  });
});
