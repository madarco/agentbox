import { execa } from 'execa';
import { CONTAINER_USER } from '@agentbox/sandbox-docker';
import { resolveAgentSpec } from '@agentbox/sandbox-core';

/** The line agy prints its takeover link on, link in group 1 (the registry row's pattern). */
const TAKEOVER_LINE = new RegExp(resolveAgentSpec('antigravity').remoteControlLine ?? '$^', 'gu');

/** The takeover URL in a capture of agy's pane (the newest), or null. */
export function takeoverUrlIn(screen: string): string | null {
  return [...screen.matchAll(TAKEOVER_LINE)].at(-1)?.[1] ?? null;
}

/**
 * Wait for agy to print its takeover URL in the session's pane. agy connects
 * before it shows it, so this polls; null when it never appears in `timeoutMs`
 * (no network, a login agy refused) and the caller prints how to look later.
 */
export async function readDockerTakeoverUrl(
  container: string,
  sessionName: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<string | null> {
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  for (;;) {
    const r = await execa(
      'docker',
      [
        'exec',
        '--user',
        CONTAINER_USER,
        container,
        'tmux',
        'capture-pane',
        '-p',
        '-J',
        '-S',
        '-200',
        '-t',
        sessionName,
      ],
      // Each capture is bounded too: a stuck exec must not outlive the deadline.
      { reject: false, timeout: Math.min(5_000, Math.max(1, deadline - Date.now())) },
    );
    const url = r.exitCode === 0 ? takeoverUrlIn(String(r.stdout ?? '')) : null;
    if (url) return url;
    if (Date.now() >= deadline) return null;
    await new Promise((res) => setTimeout(res, opts.intervalMs ?? 1_000));
  }
}
