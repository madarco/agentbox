/**
 * Screen Recording and input for the vz-macos web viewer, granted at bake time.
 *
 * Screen Sharing (`screensharingd`) sends the picture its `ScreensharingAgent` captures, and the
 * agent captures only with a Screen Recording (TCC `kTCCServiceScreenCapture`) grant; without
 * one noVNC shows a black screen. Viewer clicks and keys need `kTCCServicePostEvent` the same
 * way. Turning Screen Sharing on with `kickstart` grants neither on current macOS, and inside the
 * guest the system TCC.db is read-only even to root with Full Disk Access (SIP; measured on
 * macOS 27.2.1, "attempt to write a readonly database"). The same file on the stopped builder's
 * disk, attached on the host, is a plain SQLite file in a volume mounted with owners off, so the
 * bake writes the two rows there and the guest's tccd honours them at the next boot
 * (`screenCaptureFlag 1 postEventFlag 1`). Measurements: docs/plans/apple-vz-backlog.md.
 */
import { mkdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execa } from 'execa';

export const SCREEN_SHARING_AGENT = 'com.apple.screensharing.agent';
export const SCREEN_SHARING_SERVICES = [
  'kTCCServiceScreenCapture',
  'kTCCServicePostEvent',
] as const;
export const SYSTEM_TCC_DB = 'Library/Application Support/com.apple.TCC/TCC.db';

/**
 * `identifier "com.apple.screensharing.agent" and anchor apple` (the agent's designated
 * requirement, from `codesign -d -r-`) compiled with `csreq -r- -b`. tccd checks the client
 * against it.
 */
export const SCREEN_SHARING_AGENT_CSREQ_HEX =
  'fade0c000000003c0000000100000006000000020000001d636f6d2e6170706c652e73637265656e73686172696e672e6167656e7400000000000003';

/** The SQL that grants the Screen Sharing agent each service (auth_value 2 allowed, reason 4 system set). */
export function screenSharingGrantSql(): string {
  const rows = SCREEN_SHARING_SERVICES.map(
    (s) =>
      'INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, ' +
      `auth_version, csreq, flags) VALUES ('${s}', '${SCREEN_SHARING_AGENT}', 0, 2, 4, 1, ` +
      `X'${SCREEN_SHARING_AGENT_CSREQ_HEX}', 0);`,
  );
  return `BEGIN;\n${rows.join('\n')}\nCOMMIT;\n`;
}

/** The query that reads the grant back, one `service|auth_value` line per row. */
export const SCREEN_SHARING_CHECK_SQL =
  `SELECT service || '|' || auth_value FROM access WHERE client = '${SCREEN_SHARING_AGENT}' ` +
  `AND service IN (${SCREEN_SHARING_SERVICES.map((s) => `'${s}'`).join(', ')}) ORDER BY service;`;

/** The services from SCREEN_SHARING_SERVICES the check output does not show as allowed. */
export function missingScreenSharingGrants(checkOutput: string): string[] {
  const allowed = new Set(
    checkOutput
      .split(/\r?\n/)
      .map((l) => l.trim().split('|'))
      .filter(([, v]) => v === '2')
      .map(([s]) => s),
  );
  return SCREEN_SHARING_SERVICES.filter((s) => !allowed.has(s));
}

interface AttachedEntity {
  'dev-entry'?: string;
  'content-hint'?: string;
  role?: string;
}

/** The whole-disk device and the Data-role volume from `diskutil image attach --plist` (as JSON). */
export function parseAttachedImage(json: string): { whole: string; data: string } {
  const parsed = JSON.parse(json) as { 'system-entities'?: AttachedEntity[] };
  const entities = parsed['system-entities'] ?? [];
  const disks = entities.filter((e) => /^disk\d+$/.test(e['dev-entry'] ?? ''));
  // The image's own disk carries the partition map; the APFS containers are synthesized disks.
  const whole = (disks.find((e) => e['content-hint'] === 'GUID_partition_scheme') ?? disks[0])?.[
    'dev-entry'
  ];
  const data = entities.find((e) => e.role === 'Data')?.['dev-entry'];
  if (!whole || !data) {
    throw new Error(
      `vz-macos: the attached builder disk has no ${whole ? 'Data volume' : 'whole-disk device'} ` +
        `(${entities.map((e) => `${e['dev-entry'] ?? '?'}:${e.role ?? '-'}`).join(' ')})`,
    );
  }
  return { whole, data };
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: { input?: string; timeoutMs?: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const execaRunner: CommandRunner = async (cmd, args, opts = {}) => {
  const r = await execa(cmd, args, {
    reject: false,
    timeout: opts.timeoutMs ?? 120_000,
    ...(opts.input !== undefined ? { input: opts.input } : { stdin: 'ignore' }),
  });
  return {
    exitCode: typeof r.exitCode === 'number' ? r.exitCode : 1,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
  };
};

async function must(
  run: CommandRunner,
  what: string,
  cmd: string,
  args: string[],
  opts?: { input?: string; timeoutMs?: number },
): Promise<string> {
  const r = await run(cmd, args, opts);
  if (r.exitCode !== 0) {
    throw new Error(
      `vz-macos: ${what} failed (exit ${String(r.exitCode)}): ${(r.stderr || r.stdout).trim().slice(-400)}`,
    );
  }
  return r.stdout;
}

/**
 * Grant the Screen Sharing agent Screen Recording and input in the system TCC.db of a stopped
 * macOS disk image. The image is attached without mounting, only its Data volume is mounted
 * (hidden from Finder) under `workDir`, and both are released before this returns, also on error.
 */
export async function grantScreenSharingOnDisk(
  disk: string,
  workDir: string,
  run: CommandRunner = execaRunner,
): Promise<void> {
  const attached = await must(run, 'attaching the builder disk', 'diskutil', [
    'image',
    'attach',
    '--noMount',
    '--nobrowse',
    '--plist',
    disk,
  ]);
  const json = await must(
    run,
    'reading the attach result',
    'plutil',
    ['-convert', 'json', '-o', '-', '-'],
    {
      input: attached,
    },
  );
  const { whole, data } = parseAttachedImage(json);
  const mountPoint = join(workDir, 'data-volume');
  let mounted = false;
  try {
    await mkdir(mountPoint, { recursive: true, mode: 0o700 });
    await must(run, 'mounting the builder Data volume', 'diskutil', [
      'mount',
      '-mountOptions',
      'nobrowse',
      '-mountPoint',
      mountPoint,
      data,
    ]);
    mounted = true;
    const db = join(mountPoint, SYSTEM_TCC_DB);
    await must(run, 'writing the Screen Sharing grant', 'sqlite3', [db], {
      input: screenSharingGrantSql(),
    });
    const check = await must(run, 'reading the Screen Sharing grant back', 'sqlite3', [
      db,
      SCREEN_SHARING_CHECK_SQL,
    ]);
    const missing = missingScreenSharingGrants(check);
    if (missing.length > 0) {
      throw new Error(`vz-macos: the builder TCC.db lacks ${missing.join(', ')} after the write`);
    }
  } finally {
    if (mounted) await run('diskutil', ['unmount', mountPoint]).catch(() => undefined);
    // Eject even when the unmount failed: `eject` unmounts what is left, and an attached image
    // would hold the disk the base is moved from.
    const ej = await run('diskutil', ['eject', whole]).catch(() => undefined);
    if (!ej || ej.exitCode !== 0) {
      await run('hdiutil', ['detach', '-force', whole]).catch(() => undefined);
    }
    // rmdir, never a recursive rm: a mount point still mounted holds the guest's files.
    await rmdir(mountPoint).catch(() => undefined);
  }
}
