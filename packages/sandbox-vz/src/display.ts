/**
 * The box's native window on this Mac (plan §8): the helper's `NSWindow` with a
 * `VZVirtualMachineView`, opened, closed and captured over its control socket. The hub's
 * `POST /api/v1/boxes/{id}/display` and screenshot route are the callers; the CLI and the tray
 * reach it only through them.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { UserFacingError } from '@agentbox/core';
import {
  connectHelper,
  HelperError,
  type HelperClient,
  type ShowOptions,
} from './helper-client.js';
import { vzBoxDir } from './paths.js';

export interface BoxDisplayOptions {
  /** HOME whose `~/.agentbox/vz/boxes` holds the box (tests and scratch runs). */
  home?: string;
}

export interface BoxDisplayResult {
  /** The window is open after the call. */
  windowOpen: boolean;
  /** `show` opened a new window rather than bringing the open one to the front. */
  opened?: boolean;
}

export interface BoxScreenshot {
  png: Buffer;
  width?: number;
  height?: number;
  /** No window was open, so one was opened for the capture and closed again. */
  transient: boolean;
}

/** A first frame needs a moment after the window opens; measured blank without it. */
const FIRST_FRAME_MS = 800;

function checkSandboxId(id: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
    throw new UserFacingError(`vz: '${id}' is not a vz sandbox id`);
  }
}

async function helperFor(sandboxId: string, opts: BoxDisplayOptions): Promise<HelperClient> {
  checkSandboxId(sandboxId);
  const client = await connectHelper(vzBoxDir(sandboxId, opts.home));
  if (!client) {
    throw new UserFacingError(`vz: box ${sandboxId} is not running; start it first`);
  }
  return client;
}

/** The helper's codes, in words a hub client can show as they are. */
function displayError(err: unknown): never {
  if (err instanceof HelperError) {
    switch (err.code) {
      case 'no_display':
        throw new UserFacingError(
          'this box has no screen device (a Linux vz box is headless); open its desktop with web VNC instead',
        );
      case 'screenshot_failed':
        throw new UserFacingError(
          "the window server would not capture the box's window (is the Mac's screen locked?)",
        );
      case 'no_window':
        throw new UserFacingError("the box's window is not open");
      default:
        throw new UserFacingError(`vz: ${err.message}`);
    }
  }
  throw err;
}

/** Open the box's window on this Mac, or bring the open one to the front. */
export async function showBoxWindow(
  sandboxId: string,
  opts: BoxDisplayOptions & ShowOptions = {},
): Promise<BoxDisplayResult> {
  const client = await helperFor(sandboxId, opts);
  try {
    const r = await client.show({
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.webUrl !== undefined ? { webUrl: opts.webUrl } : {}),
    });
    return { windowOpen: true, opened: r.opened };
  } catch (err) {
    return displayError(err);
  }
}

/** Close the box's window if one is open. The VM keeps running. */
export async function hideBoxWindow(
  sandboxId: string,
  opts: BoxDisplayOptions = {},
): Promise<BoxDisplayResult> {
  const client = await helperFor(sandboxId, opts);
  try {
    await client.hide();
    return { windowOpen: false };
  } catch (err) {
    return displayError(err);
  }
}

/**
 * A PNG of the box's window. With no window open, one is opened for the capture and closed
 * again, since an off-screen view captures black (§8). Fails while the Mac's screen is locked.
 */
export async function captureBoxWindow(
  sandboxId: string,
  opts: BoxDisplayOptions & { title?: string } = {},
): Promise<BoxScreenshot> {
  const client = await helperFor(sandboxId, opts);
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-vz-shot-'));
  let transient = false;
  try {
    const state = await client.state();
    if (!state.hasDisplay) displayError(new HelperError('no_display', 'no display', 'screenshot'));
    if (!state.windowOpen) {
      transient = true;
      await client.show(opts.title ? { title: opts.title } : {});
      await delay(FIRST_FRAME_MS);
    }
    const shot = await client.screenshot(join(dir, 'screen.png'));
    return {
      png: await readFile(shot.path),
      ...(shot.width !== undefined ? { width: shot.width } : {}),
      ...(shot.height !== undefined ? { height: shot.height } : {}),
      transient,
    };
  } catch (err) {
    return displayError(err);
  } finally {
    if (transient) await client.hide().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}
