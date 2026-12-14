import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBox } from '../lib/box.js';
import { browserAvailable, screenshotAfter } from '../lib/browser.js';
import { ab, run } from '../lib/exec.js';
import { hubBox, hubJson, hubTarget, lanIp } from '../lib/hub.js';
import { judge } from '../lib/judge.js';
import type { Ctx, ScenarioDef } from '../lib/runner.js';
import type { Target } from '../lib/targets.js';
import { isVzTarget, screenLocked, windowBusyReason } from '../lib/vz.js';

interface S12Vars {
  repo: string;
  id: string;
  /** The noVNC viewer through the hub's screen proxy, as a browser on another device gets it. */
  viewer?: string;
}
const v = (ctx: Ctx) => ctx.vars as unknown as S12Vars;

/** A Linux `vz` box is headless: no screen device, so no native window (web VNC only). */
const headless = (t: Target): boolean => t.provider === 'vz';

/** What the guest's desktop looks like, for the judge. */
const DESKTOP: Record<string, string> = {
  vz: 'a Linux X desktop (a plain background, a window manager or a browser window)',
  'vz-omarchy':
    "Omarchy's Hyprland desktop (a wallpaper, a top bar, maybe a terminal or browser window)",
  'vz-macos': 'the macOS desktop (menu bar, Dock, wallpaper or a Finder window)',
};

/** noVNC patched in every vz-macos box to take classic VNC auth (packages/sandbox-vz/src/macos-novnc.ts). */
const MACOS_NOVNC_MARKER = '_rfbCredentials.username) ? [2] : types';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The first frame of the RFB stream: the server's `RFB xxx.yyy\n` version. */
async function rfbGreeting(url: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(url, ['binary']);
    ws.binaryType = 'arraybuffer';
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`no RFB greeting from ${url} within 20s`));
    }, 20_000);
    ws.onmessage = (ev: MessageEvent) => {
      clearTimeout(timer);
      const data = ev.data as ArrayBuffer | string;
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('latin1');
      ws.close();
      resolve(text.slice(0, 12));
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`WebSocket to ${url} failed`));
    };
  });
}

export const s12: ScenarioDef = {
  id: 's12',
  title: 'Apple VZ screens: native window and web VNC',
  covers: ['VZ-001', 'VZ-002', 'VZ-003', 'VZ-004', 'SCREEN-001'],
  boxes: 1,
  skipOn: (t) => (isVzTarget(t) ? undefined : 'vz targets only'),
  steps: [
    {
      name: 'create a box',
      fn: async (ctx) => {
        // A local repo: the screen needs no GitHub.
        const repo = join(ctx.dir, 'repo');
        mkdirSync(repo, { recursive: true });
        writeFileSync(join(repo, 'README.md'), '# e2e vz screen\n');
        await run('git', ['init', '-q'], { cwd: repo, log: ctx.log });
        await run('git', ['add', '-A'], { cwd: repo, log: ctx.log });
        await run('git', ['commit', '-qm', 'e2e: vz screen'], { cwd: repo, log: ctx.log });
        await createBox(ctx, ctx.box(), repo);
        const b = await hubBox(ctx.box());
        if (!b) throw new Error(`${ctx.box()} missing from /api/v1/boxes after create`);
        Object.assign(ctx.vars, { repo, id: b.id } satisfies S12Vars);
      },
    },
    {
      name: 'the box payload says whether it has a native window',
      covers: ['VZ-001'],
      fn: async (ctx) => {
        const b = await hubBox(ctx.box());
        const want = headless(ctx.target) ? undefined : true;
        if (b?.['nativeScreen'] !== want)
          throw new Error(
            `nativeScreen is ${JSON.stringify(b?.['nativeScreen'])}, want ${String(want)} on ${ctx.target.provider}`,
          );
      },
    },
    {
      name: 'a headless vz box refuses --native and points at web VNC',
      covers: ['VZ-001'],
      group: 'native',
      skipOn: (t) => (headless(t) ? undefined : `${t.provider} has a native window`),
      fn: async (ctx) => {
        const r = await ab(['screen', ctx.box(), '--native'], {
          cwd: v(ctx).repo,
          log: ctx.log,
          allowFail: true,
        });
        const text = r.stdout + r.stderr;
        if (r.exitCode === 0) throw new Error(`screen --native succeeded on a vz box: ${text}`);
        if (!/headless/.test(text) || !/agentbox screen/.test(text))
          throw new Error(`the refusal does not explain itself:\n${text}`);
      },
    },
    {
      name: '`screen --native` opens, focuses and closes the VM window',
      covers: ['VZ-001'],
      group: 'native',
      skipOn: (t) => (headless(t) ? 'a vz box is headless' : windowBusyReason()),
      fn: async (ctx) => {
        const open = await ab(['screen', ctx.box(), '--native'], {
          cwd: v(ctx).repo,
          log: ctx.log,
        });
        if (!/opened the window|brought the window/.test(open.stdout))
          throw new Error(`screen --native printed: ${open.stdout}`);
        const again = await hubJson<{ windowOpen?: boolean; opened?: boolean }>(
          `/api/v1/boxes/${encodeURIComponent(v(ctx).id)}/display`,
          { body: { action: 'show' } },
        );
        if (again.windowOpen !== true || again.opened !== false)
          throw new Error(`a second show answered ${JSON.stringify(again)}, want the open window`);
        const hide = await ab(['screen', ctx.box(), '--native', '--hide'], {
          cwd: v(ctx).repo,
          log: ctx.log,
        });
        if (!/closed the window/.test(hide.stdout))
          throw new Error(`screen --native --hide printed: ${hide.stdout}`);
        const b = await hubBox(ctx.box());
        if ((b?.state ?? b?.status) !== 'running')
          throw new Error(
            `the box is ${String(b?.state ?? b?.status)} after closing its window, want running`,
          );
      },
    },
    {
      name: 'the window screenshot is a PNG of the guest screen',
      covers: ['VZ-002'],
      group: 'native',
      skipOn: (t) =>
        headless(t)
          ? 'a vz box is headless'
          : screenLocked()
            ? 'the window server refuses a capture while the screen is locked'
            : windowBusyReason(),
      fn: async (ctx) => {
        const png = join(ctx.dir, 'window.png');
        await ab(['screen', ctx.box(), '--screenshot', png], { cwd: v(ctx).repo, log: ctx.log });
        if (!existsSync(png)) throw new Error(`no ${png} after screen --screenshot`);
        const head = readFileSync(png).subarray(0, 8);
        if (!head.equals(PNG_MAGIC)) throw new Error(`${png} is not a PNG`);
        const size = statSync(png).size;
        if (size < 10_000) throw new Error(`${png} is ${String(size)} bytes; a desktop is larger`);
        await judge(
          ctx,
          png,
          `A screenshot of a virtual machine's window showing ${DESKTOP[ctx.target.provider] ?? 'a desktop'}. ` +
            'Not an all-black or empty image.',
        );
      },
    },
    {
      name: 'web VNC from another device goes through a screen ticket',
      covers: ['VZ-003', 'VZ-004', 'SCREEN-001'],
      group: 'web',
      skipOn: () => (lanIp() ? undefined : 'this Mac has no LAN address'),
      fn: async (ctx) => {
        const hub = await hubTarget();
        const base = `http://${lanIp() ?? ''}:${new URL(hub.url).port}`;
        // A page route: the hub's cookie is its credential there (the value is the token).
        const r = await fetch(`${base}/boxes/${encodeURIComponent(v(ctx).id)}/vnc`, {
          redirect: 'manual',
          headers: { cookie: `agentbox_hub_token=${hub.token}` },
        });
        const location = r.headers.get('location') ?? '';
        if (r.status !== 302 || !location.startsWith('/screen/'))
          throw new Error(
            `GET /boxes/:id/vnc from ${base} answered ${String(r.status)} -> "${location}", want a 302 to /screen/<ticket>/…`,
          );
        const ticket = location.split('/')[2] ?? '';
        const page = await fetch(`${base}${location}`);
        const html = await page.text();
        const csp = page.headers.get('content-security-policy') ?? '';
        const problems: string[] = [];
        if (page.status !== 200) problems.push(`viewer page ${String(page.status)}`);
        if (!/novnc/i.test(html)) problems.push('the viewer page is not noVNC');
        if (!/\bsandbox\b/.test(csp) || /allow-same-origin/.test(csp))
          problems.push(`CSP "${csp}" does not sandbox the box's page`);
        if (page.headers.get('set-cookie')) problems.push('the box page set a cookie on the hub');
        if (ctx.target.provider === 'vz-macos') {
          const rfb = await fetch(`${base}/screen/${ticket}/core/rfb.js`).then((x) => x.text());
          if (!rfb.includes(MACOS_NOVNC_MARKER))
            problems.push("the box's noVNC lacks the classic-VNC-auth patch");
        }
        if (problems.length) throw new Error(problems.join('; '));
        const greeting = await rfbGreeting(
          `ws://${new URL(base).host}/screen/${ticket}/websockify`,
        );
        if (!/^RFB \d{3}\.\d{3}\n$/.test(greeting))
          throw new Error(`the RFB stream began with ${JSON.stringify(greeting)}`);
        if (ctx.target.provider === 'vz-macos' && !greeting.startsWith('RFB 003.889'))
          throw new Error(`macOS Screen Sharing greets RFB 003.889; got ${greeting.trim()}`);
        v(ctx).viewer = `${base}${location}`;
        ctx.note(`${greeting.trim()} through ${base}/screen/<ticket>`);
      },
    },
    {
      name: 'the web viewer shows the guest desktop',
      covers: ['VZ-003'],
      group: 'web',
      skipOn: (t) =>
        !browserAvailable()
          ? 'needs Google Chrome for a headless screenshot'
          : t.provider === 'vz-macos' && screenLocked()
            ? "macOS Screen Sharing sends a black picture while the host's screen is locked"
            : undefined,
      fn: async (ctx) => {
        const viewer = v(ctx).viewer;
        if (!viewer) throw new Error('no viewer URL from the previous step');
        const png = join(ctx.dir, 'web-vnc.png');
        await screenshotAfter(viewer, png, ctx.log, 15_000);
        await judge(
          ctx,
          png,
          `A noVNC web viewer connected to a remote desktop, showing ${DESKTOP[ctx.target.provider] ?? 'a desktop'}. ` +
            'Not a password or credentials form, not a "Failed to connect" or "Disconnected" message, and not an all-black screen.',
        );
      },
    },
  ],
  teardown: async (ctx) => {
    if (headless(ctx.target) || !v(ctx).repo) return;
    await ab(['screen', ctx.box(), '--native', '--hide'], {
      cwd: v(ctx).repo,
      log: ctx.log,
      allowFail: true,
    });
  },
};
