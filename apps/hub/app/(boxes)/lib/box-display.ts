// The box's native window on the Mac running this hub: the vz helper's VM window,
// opened, closed and captured. Only providers with `nativeScreen` (vz-macos,
// vz-omarchy); the CLI and the tray reach it only through these routes.
import { setTimeout as delay } from 'node:timers/promises';
import { hasNativeScreen } from '@agentbox/config';
import type { BoxRecord } from '@agentbox/core';
import type {
  BoxDisplayResult,
  BoxScreenshotResult,
  HubBackend,
} from '../../../lib/boxes/backend-types';
import { errMsg, findOrHydrateBox, providerForBox, type BoxBackendDeps } from './box-access';

/** Why `box` has no native window here, or null when it has one. */
export function nativeScreenRefusal(box: BoxRecord): string | null {
  const provider = box.provider ?? 'docker';
  if (!hasNativeScreen(provider)) {
    return provider === 'vz'
      ? `box ${box.name} has no screen device (a Linux vz box is headless); open its desktop with \`agentbox screen\` (web VNC)`
      : `box ${box.name} (${provider}) has no native window; only vz-macos and vz-omarchy boxes do`;
  }
  if (!box.cloud?.sandboxId) return `box ${box.name} has no VM recorded`;
  return null;
}

const WEB_URL_TIMEOUT_MS = 3000;

/**
 * The box's web URL for the window's Open Web button, resolved the way `GET /boxes/:id/web`
 * does (live Portless alias, else the loopback forward). Best-effort and bounded: a box whose
 * URL cannot be resolved gets a window without the button, never a slower or failed show.
 */
async function webUrlFor(box: BoxRecord): Promise<{ webUrl?: string }> {
  try {
    const provider = await providerForBox(box);
    const url = await Promise.race([
      provider.resolveUrl(box, { kind: 'web' }),
      delay(WEB_URL_TIMEOUT_MS).then(() => undefined),
    ]);
    return url ? { webUrl: url } : {};
  } catch {
    return {};
  }
}

export function createBoxDisplayBackend({
  hydrate,
}: Pick<BoxBackendDeps, 'hydrate'>): Pick<HubBackend, 'display' | 'screenshot'> {
  async function target(id: string): Promise<{ box: BoxRecord; sandboxId: string } | string> {
    const box = await findOrHydrateBox(id, hydrate);
    if (!box) return `box ${id} not found`;
    const why = nativeScreenRefusal(box);
    if (why) return why;
    return { box, sandboxId: box.cloud?.sandboxId ?? '' };
  }

  return {
    async display(id, action): Promise<BoxDisplayResult> {
      try {
        const t = await target(id);
        if (typeof t === 'string') return { ok: false, error: t };
        const vz = await import('@agentbox/sandbox-vz');
        const r =
          action === 'show'
            ? await vz.showBoxWindow(t.sandboxId, {
                title: t.box.name,
                ...(await webUrlFor(t.box)),
              })
            : await vz.hideBoxWindow(t.sandboxId);
        return {
          ok: true,
          windowOpen: r.windowOpen,
          ...(r.opened === undefined ? {} : { opened: r.opened }),
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async screenshot(id): Promise<BoxScreenshotResult> {
      try {
        const t = await target(id);
        if (typeof t === 'string') return { ok: false, error: t };
        const vz = await import('@agentbox/sandbox-vz');
        const shot = await vz.captureBoxWindow(t.sandboxId, { title: t.box.name });
        return {
          ok: true,
          png: shot.png,
          ...(shot.width === undefined ? {} : { width: shot.width }),
          ...(shot.height === undefined ? {} : { height: shot.height }),
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
}
