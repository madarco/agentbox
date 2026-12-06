/**
 * The relay's own {@link BoxLinkOps}: where a box's link may open and how a
 * login callback reaches the box, resolved from the box record and the
 * provider modules this process already loads (the hub's in-process map, or
 * the CLI's bundle for a lean relay).
 *
 * Port carriage, per provider:
 * - docker: one `docker exec -i <container> node …` per connection, a pipe to
 *   the box's `localhost:<port>` (the image has node, no nc/socat).
 * - providers whose `previewUrl` is an SSH `-L` forward on this machine's
 *   loopback (hetzner, digitalocean, vz, vz-omarchy, vz-macos): connect to
 *   that forward. It lands on the guest's 127.0.0.1, so a listener bound to
 *   loopback only is reached.
 * - everything else (an HTTPS preview URL: daytona, e2b, vercel; remote-docker,
 *   whose arbitrary ports are not published): unsupported for now, see
 *   docs/plans/box-links-plan.md.
 */

import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import type { BoxRecord } from '@agentbox/core';
import { hasNativeScreen, loadEffectiveConfig, OPEN_LINKS_IN } from '@agentbox/config';
import { boxBrowserCommand, boxDesktopFor, findBox, readState } from '@agentbox/sandbox-core';
import { resolveCloudBackend } from './host-actions.js';
import { childProcessStream, type BoxPortDial } from './link-forward.js';
import type { BoxLinkOps, OpenLinksIn } from './open-link.js';
import { defaultResolveProvider } from './persistent-boxes.js';

/**
 * In-box pipe: stdin/stdout <-> localhost:<port>. `autoSelectFamily` tries
 * 127.0.0.1 and ::1, since a CLI that listens on `localhost` may have bound
 * either.
 */
const NODE_PIPE =
  "const s=require('net').connect({port:+process.argv[1],host:'localhost',autoSelectFamily:true});" +
  's.on("error",()=>process.exit(1));s.on("connect",()=>{process.stdin.pipe(s);s.pipe(process.stdout);});' +
  's.on("end",()=>process.stdout.end());process.stdin.on("end",()=>s.end());';

const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:(\d+)\/?$/;

export interface DefaultBoxLinkOpsOptions {
  /** Test seam. */
  findRecord?: (boxId: string) => Promise<BoxRecord | null>;
}

async function recordOf(boxId: string): Promise<BoxRecord | null> {
  const hit = findBox(boxId, await readState());
  return hit.kind === 'ok' ? hit.box : null;
}

function providerOf(box: BoxRecord): string {
  return box.provider ?? 'docker';
}

/** True when `box` has a screen a browser can open on. */
export function boxHasDisplay(box: Pick<BoxRecord, 'provider' | 'vncEnabled'>): boolean {
  return hasNativeScreen(box.provider ?? 'docker') || box.vncEnabled === true;
}

export function defaultBoxLinkOps(opts: DefaultBoxLinkOpsOptions = {}): BoxLinkOps {
  const find = opts.findRecord ?? recordOf;
  const need = async (boxId: string): Promise<BoxRecord> => {
    const box = await find(boxId);
    if (!box) throw new Error(`box ${boxId} not found`);
    return box;
  };

  return {
    async preference(boxId): Promise<OpenLinksIn> {
      // The box's project config may override the global default, so read from
      // its project root when this machine has it.
      const box = await find(boxId).catch(() => null);
      const root = box?.projectRoot && existsSync(box.projectRoot) ? box.projectRoot : homedir();
      const v = (await loadEffectiveConfig(root)).effective.box.openLinksIn;
      return (OPEN_LINKS_IN as readonly string[]).includes(v) ? v : 'host';
    },

    async hasDisplay(boxId): Promise<boolean> {
      const box = await find(boxId);
      return box ? boxHasDisplay(box) : false;
    },

    async openInBox(boxId, url): Promise<void> {
      const box = await need(boxId);
      const name = providerOf(box);
      const provider = await defaultResolveProvider(name);
      if (!provider) throw new Error(`provider ${name} is not available here`);
      const res = await provider.exec(
        box,
        ['bash', '-lc', boxBrowserCommand(boxDesktopFor(name), url)],
        { user: 'vscode' },
      );
      if (res.exitCode !== 0) {
        throw new Error(res.stderr.trim() || res.stdout.trim() || `exit ${String(res.exitCode)}`);
      }
    },

    async portDial(boxId, port): Promise<BoxPortDial | null> {
      const box = await need(boxId);
      const name = providerOf(box);
      if (name === 'docker') {
        const container = box.container;
        if (!container) return null;
        return () =>
          childProcessStream([
            'docker',
            'exec',
            '-i',
            container,
            'node',
            '-e',
            NODE_PIPE,
            String(port),
          ]);
      }
      const sandboxId = box.cloud?.sandboxId;
      if (!sandboxId) return null;
      const backend = await resolveCloudBackend(name);
      const preview = await backend.previewUrl(
        {
          sandboxId,
          ...(box.cloud?.sandboxClass ? { sandboxClass: box.cloud.sandboxClass } : {}),
        },
        port,
      );
      const m = LOOPBACK_URL.exec(preview.url);
      if (!m) return null;
      const local = Number(m[1]);
      return () =>
        new Promise<Duplex>((resolve, reject) => {
          const s = connect({ port: local, host: '127.0.0.1' }, () => resolve(s));
          s.once('error', reject);
        });
    },
  };
}
