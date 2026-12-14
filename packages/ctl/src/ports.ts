import { spawn } from 'node:child_process';

interface RunResult {
  exitCode: number;
  stdout: string;
}

export type PortCommandRunner = (cmd: string, args: string[]) => Promise<RunResult>;

const run: PortCommandRunner = (cmd, args) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
    child.on('error', () => resolve({ exitCode: 127, stdout }));
    child.on('close', (code) => resolve({ exitCode: code ?? -1, stdout }));
  });

function toPort(raw: string): number | null {
  const port = Number.parseInt(raw, 10);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

function sortedUnique(ports: Iterable<number>): number[] {
  return [...new Set(ports)].sort((a, b) => a - b);
}

/**
 * Rows of `ss -ltnH` (State Recv-Q Send-Q Local Peer) or Linux `netstat -ltn`
 * (Proto Recv-Q Send-Q Local Foreign State): the 4th column is the local
 * `addr:port`, the port after its last colon.
 */
export function parseLinuxListening(out: string): number[] {
  const ports: number[] = [];
  for (const line of out.split('\n')) {
    const local = line.trim().split(/\s+/)[3];
    if (!local) continue;
    const colon = local.lastIndexOf(':');
    if (colon === -1) continue;
    const port = toPort(local.slice(colon + 1));
    if (port !== null) ports.push(port);
  }
  return sortedUnique(ports);
}

/**
 * `lsof -nP -iTCP -sTCP:LISTEN -Fn`: one `n<addr>:<port>` line per listening
 * socket (`*:3000`, `127.0.0.1:8080`, `[::1]:3000`), between `p`/`f` lines.
 */
export function parseLsofListening(out: string): number[] {
  const ports: number[] = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('n')) continue;
    const colon = line.lastIndexOf(':');
    if (colon === -1) continue;
    const port = toPort(line.slice(colon + 1));
    if (port !== null) ports.push(port);
  }
  return sortedUnique(ports);
}

/**
 * BSD `netstat -an -p tcp`: `tcp4 0 0 127.0.0.1.3000 *.* LISTEN`. The local
 * address ends in `.<port>`, IPv6 included (`::1.3000`).
 */
export function parseBsdNetstatListening(out: string): number[] {
  const ports: number[] = [];
  for (const line of out.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (!cols[0]?.startsWith('tcp') || cols[5] !== 'LISTEN') continue;
    const local = cols[3] ?? '';
    const dot = local.lastIndexOf('.');
    if (dot === -1) continue;
    const port = toPort(local.slice(dot + 1));
    if (port !== null) ports.push(port);
  }
  return sortedUnique(ports);
}

/**
 * Live-discover listening TCP ports inside the box, sorted and de-duplicated.
 *
 * Linux: `ss -ltnH` (iproute2, in the base image), else `netstat -ltn`.
 * darwin (a vz-macos box): `lsof`, which as the box user lists the box user's
 * listeners, the processes ctl and the agent start; macOS's own root daemons
 * (sshd, Screen Sharing) are not ours to report. BSD `netstat` when lsof is
 * missing.
 */
export async function discoverListeningPorts(
  platform: NodeJS.Platform = process.platform,
  exec: PortCommandRunner = run,
): Promise<number[]> {
  if (platform === 'darwin') {
    const lsof = await exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fn']);
    // lsof exits 1 when nothing matched, and also when it could not inspect some
    // process; what it printed is still right. Only a missing lsof falls back.
    if (lsof.exitCode === 0 || lsof.exitCode === 1) {
      return parseLsofListening(lsof.stdout);
    }
    const ns = await exec('netstat', ['-an', '-p', 'tcp']);
    return ns.exitCode === 0 ? parseBsdNetstatListening(ns.stdout) : [];
  }
  let out = await exec('ss', ['-ltnH']);
  if (out.exitCode !== 0) {
    out = await exec('netstat', ['-ltn']);
    if (out.exitCode !== 0) return [];
  }
  return parseLinuxListening(out.stdout);
}
