/**
 * Start one of the box's library MCP servers (docs/mcp-servers-plan.md,
 * "Delivery to a box"): its resolved env comes over the relay (`mcp.env`) and
 * lives in two places, the server process's own env and a 0600 file on a
 * tmpfs that is removed when the session ends. Never in an agent config file,
 * argv, a log line, or a disk checkpoint.
 */
import { rmSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { normalizeMcpRunner } from '@agentbox/core';
import { postRpcAwait } from '../relay-rpc.js';
import { httpConnection, stdioConnection, type McpConnection } from './connection.js';

/** One server as `mcp.servers` serves it (secret references only). */
export interface BoxMcpServer {
  name: string;
  placement: 'box' | 'hub' | 'pc';
  transport: 'stdio' | 'http' | 'sse';
  version: string;
  command?: string;
  args?: string[];
  url?: string;
  /** hub / pc: how long the relay waits on the server per message (#691). */
  timeoutMs?: number;
}

export interface McpServersSet {
  library: boolean;
  servers: BoxMcpServer[];
}

export interface McpEnv {
  name: string;
  version: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  missing: string[];
}

const RPC_TIMEOUT_MS = 60_000;

async function rpc<T>(method: string, params: unknown): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${method}: the relay did not answer`)),
      RPC_TIMEOUT_MS,
    );
  });
  try {
    const r = await Promise.race([postRpcAwait(method, params, { quiet: true }), timeout]);
    if (r.exitCode !== 0) {
      throw new Error(r.stderr.trim() || `${method} failed (exit ${String(r.exitCode)})`);
    }
    return JSON.parse(r.stdout) as T;
  } finally {
    clearTimeout(timer);
  }
}

export function fetchMcpServers(): Promise<McpServersSet> {
  return rpc<McpServersSet>('mcp.servers', {});
}

export function fetchMcpEnv(name: string): Promise<McpEnv> {
  return rpc<McpEnv>('mcp.env', { name });
}

/**
 * Where env files live: the first candidate on a tmpfs. A docker box's
 * `/run/agentbox` is a bind mount of a host folder (its ctl socket dir), so a
 * file there would land on the host's disk; `/dev/shm` is a tmpfs in every
 * container.
 */
export const MCP_RUN_DIR_CANDIDATES = ['/run/agentbox/mcp', '/dev/shm/agentbox-mcp'];

/** The mount a path lives on, from `/proc/mounts` text: the longest matching mount point. */
export function fsTypeOf(path: string, mounts: string): string | null {
  let best: { point: string; type: string } | null = null;
  for (const line of mounts.split('\n')) {
    const [, point, type] = line.split(' ');
    if (!point || !type) continue;
    const p = point.replace(/\\040/g, ' ');
    const inside = path === p || path.startsWith(p === '/' ? '/' : `${p}/`);
    if (inside && (!best || p.length > best.point.length)) best = { point: p, type };
  }
  return best?.type ?? null;
}

export async function mcpRunDir(
  readMounts: () => Promise<string> = () => readFile('/proc/mounts', 'utf8'),
): Promise<string> {
  const mounts = await readMounts().catch(() => '');
  for (const dir of MCP_RUN_DIR_CANDIDATES) {
    if (fsTypeOf(dir, mounts) !== 'tmpfs') continue;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      return dir;
    } catch {
      // not writable by this user: try the next one
    }
  }
  throw new Error(
    `no tmpfs to hold MCP secrets (tried ${MCP_RUN_DIR_CANDIDATES.join(', ')}); refusing to write them to disk`,
  );
}

function envFileText(values: Record<string, string>): string {
  return Object.entries(values)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}\n`)
    .join('');
}

let envFileSeq = 0;

/**
 * Env files this process wrote and has not removed. The process exits right
 * after closing its servers (before a child's exit event runs), so the files
 * are also removed synchronously on exit; a secret must not outlive the
 * session that needed it.
 */
const liveEnvFiles = new Set<string>();
let exitHookInstalled = false;

function removeOnExit(path: string): void {
  liveEnvFiles.add(path);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const f of liveEnvFiles) rmSync(f, { force: true });
  });
}

/** Remove one env file now (idempotent). */
export async function removeEnvFile(path: string): Promise<void> {
  liveEnvFiles.delete(path);
  await rm(path, { force: true });
}

/** The env files still on disk from this process (tests). */
export function liveEnvFilesForTest(): string[] {
  return [...liveEnvFiles];
}

/**
 * Write one server's resolved values, 0600. Returns the path. Named per process
 * and launch: several agents each run their own aggregator, and one closing
 * must not remove the file another's server was started from.
 */
export async function writeEnvFile(dir: string, env: McpEnv): Promise<string> {
  envFileSeq += 1;
  const path = join(dir, `${env.name}.${String(process.pid)}-${String(envFileSeq)}.env`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, envFileText({ ...env.env, ...prefixed(env.headers) }), { mode: 0o600 });
  await chmod(path, 0o600);
  removeOnExit(path);
  return path;
}

function prefixed(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[`HTTP_HEADER_${k}`] = v;
  return out;
}

export interface LaunchedServer {
  connection: McpConnection;
  /** Removes the env file. Called when the server is closed. */
  cleanup(): Promise<void>;
  missing: string[];
}

/** Start one `box`-placement server and connect to it. */
export async function launchMcpServer(
  server: BoxMcpServer,
  deps: {
    fetchEnv?: (name: string) => Promise<McpEnv>;
    runDir?: () => Promise<string>;
    stderr?: NodeJS.WritableStream;
    cwd?: string;
  } = {},
): Promise<LaunchedServer> {
  if (server.placement !== 'box') {
    throw new Error(`${server.name} runs in ${server.placement} placement, not in this box`);
  }
  // Everything that can refuse the server is checked before a secret is written.
  if (server.transport === 'stdio' && !server.command)
    throw new Error(`${server.name} has no command`);
  if (server.transport === 'http' && !server.url) throw new Error(`${server.name} has no url`);
  if (server.transport === 'sse') {
    throw new Error(`${server.name}: the legacy sse transport is not supported in a box yet`);
  }
  const env = await (deps.fetchEnv ?? fetchMcpEnv)(server.name);
  const dir = await (deps.runDir ?? mcpRunDir)();
  const file = await writeEnvFile(dir, env);
  const cleanup = () => removeEnvFile(file);
  if (server.transport === 'stdio') {
    const connection = stdioConnection({
      command: normalizeMcpRunner(server.command ?? ''),
      args: server.args ?? [],
      env: { ...process.env, ...env.env },
      ...(deps.cwd ? { cwd: deps.cwd } : {}),
      ...(deps.stderr ? { stderr: deps.stderr } : {}),
    });
    connection.onClose(() => void cleanup());
    return { connection, cleanup, missing: env.missing };
  }
  if (server.transport === 'http') {
    const connection = httpConnection({ url: server.url ?? '', headers: env.headers });
    connection.onClose(() => void cleanup());
    return { connection, cleanup, missing: env.missing };
  }
  await cleanup();
  throw new Error(`${server.name}: transport ${String(server.transport)} is not supported`);
}
