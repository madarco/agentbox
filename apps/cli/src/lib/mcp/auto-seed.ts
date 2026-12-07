/**
 * The first seed of the hub's MCP library from this PC
 * (docs/mcp-servers-plan.md, Phase 1), offered on create:
 *
 * - User-scope configs only (claude's user scope, codex, opencode,
 *   `~/.config/mcp/mcp.json`). A project's `.mcp.json` and claude's
 *   per-project servers come from whatever repo is checked out, which may not
 *   be trusted: they reach the library only through an explicit `agentbox mcp`
 *   upload (and Phase 4 requests).
 * - It shows what would go up (names, transport, command or url host, key
 *   names, never values) and asks. With no terminal, or `-y`, it does not seed
 *   and prints the `agentbox mcp` hint once per hub.
 * - It never fails the create. The hub's `mcp/.seeded` marker is never removed,
 *   so this PC's memo (`~/.agentbox/mcp-seeded.json`) cannot go stale.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import { withHubTargetQuiet } from '../../control-plane/with-hub.js';

function memoPath(): string {
  return join(STATE_DIR, 'mcp-seeded.json');
}

const normalizeUrl = (url: string) => url.replace(/\/+$/, '');

type MemoKey = 'hubs' | 'hinted';

async function memo(): Promise<Record<MemoKey, string[]>> {
  const out: Record<MemoKey, string[]> = { hubs: [], hinted: [] };
  try {
    const parsed = JSON.parse(await readFile(memoPath(), 'utf8')) as Record<string, unknown>;
    for (const k of ['hubs', 'hinted'] as const) {
      const v = parsed[k];
      if (Array.isArray(v)) out[k] = v.filter((h): h is string => typeof h === 'string');
    }
  } catch {
    // no memo yet
  }
  return out;
}

/** `hubs`: seeded, or the person said no; `hinted`: told about `agentbox mcp` once. */
async function remember(key: MemoKey, url: string): Promise<void> {
  const m = await memo();
  m[key] = [...new Set([...m[key], normalizeUrl(url)])].sort();
  await mkdir(dirname(memoPath()), { recursive: true });
  await writeFile(memoPath(), `${JSON.stringify(m, null, 2)}\n`);
}

/** One line per server: name, transport, command or url host, key names. Never a value. */
export function describeForSeed(
  servers: readonly {
    name: string;
    def: { transport: string; command?: string; url?: string };
    secrets: Record<string, string>;
  }[],
): string {
  return servers
    .map((s) => {
      let runs = s.def.command ?? '';
      if (s.def.url) {
        try {
          runs = new URL(s.def.url).host;
        } catch {
          runs = '?';
        }
      }
      const keys = Object.keys(s.secrets);
      return `${s.name}  ${s.def.transport}  ${runs}${keys.length > 0 ? `  keys: ${keys.join(', ')}` : ''}`;
    })
    .join('\n');
}

export async function autoSeedMcp(opts: {
  url?: string;
  /** `--no-mcp`: this create wants no library servers; do not offer a seed. */
  skip?: boolean;
  /** A person can answer (a terminal, no `-y`). */
  interactive: boolean;
  /** Asks yes/no; the default is clack's confirm. */
  confirm?: (summary: string) => Promise<boolean>;
  announce: (line: string) => void;
  debug?: (line: string) => void;
}): Promise<void> {
  if (opts.skip) return;
  try {
    const { resolveHubApiTarget } = await import('../../commands/control-plane.js');
    const target = await resolveHubApiTarget(opts.url, { quiet: true });
    if (!target) {
      opts.debug?.('mcp seed skipped: no hub could be resolved; the next create retries');
      return;
    }
    const m = await memo();
    if (m.hubs.includes(normalizeUrl(target.url))) return;
    const { scanPcMcpServers } = await import('@agentbox/sandbox-core');
    const { tryGetMachineId } = await import('@agentbox/config');
    // User scope only: no projectDir, so no `.mcp.json` and no claude project scope.
    const scan = await scanPcMcpServers({ hostId: tryGetMachineId() ?? 'pc' });
    if (scan.servers.length === 0) {
      opts.debug?.(`mcp seed skipped: no MCP servers on this PC to seed ${target.url} with`);
      return;
    }
    if (!opts.interactive && m.hinted.includes(normalizeUrl(target.url))) return;
    // Only a library never seeded is offered (or hinted at): a seeded one
    // takes servers through `agentbox mcp`.
    const listed = await withHubTargetQuiet(target, (client) => client.listMcpServers());
    if (!listed.ok) {
      opts.debug?.(
        `mcp seed failed against ${target.url}: ${listed.error}; the next create retries`,
      );
      return;
    }
    if (listed.value.seeded) {
      await remember('hubs', target.url);
      return;
    }
    if (!opts.interactive) {
      opts.announce(
        `This PC has ${String(scan.servers.length)} MCP server(s) the hub's library does not: run \`agentbox mcp\` to upload the ones boxes should get.`,
      );
      await remember('hinted', target.url);
      return;
    }
    const summary = describeForSeed(scan.servers);
    const ask =
      opts.confirm ??
      (async (text: string) => {
        const { confirm, isCancel, note } = await import('@clack/prompts');
        note(text, 'MCP servers on this PC');
        const yes = await confirm({
          message: 'Upload these to the hub library, with their keys, so boxes get them?',
          initialValue: false,
        });
        return !isCancel(yes) && yes;
      });
    if (!(await ask(summary))) {
      await remember('hubs', target.url);
      opts.announce('Not uploaded. `agentbox mcp` uploads MCP servers when you want them.');
      return;
    }
    const res = await withHubTargetQuiet(target, (client) =>
      client.seedMcpLibrary(
        scan.servers.map((s) => ({
          ...s.def,
          ...(Object.keys(s.secrets).length > 0 ? { secrets: s.secrets } : {}),
        })),
      ),
    );
    if (!res.ok) {
      opts.debug?.(`mcp seed failed against ${target.url}: ${res.error}; the next create retries`);
      return;
    }
    await remember('hubs', target.url);
    if (res.value.stored.length > 0) {
      opts.announce(
        `Uploaded ${String(res.value.stored.length)} MCP server(s) to the hub library: ${res.value.stored.join(', ')} (\`agentbox mcp\` to review)`,
      );
    }
    for (const s of [...scan.skipped, ...res.value.skipped]) {
      opts.announce(`MCP server ${s.name} not uploaded: ${s.reason}`);
    }
  } catch (err) {
    opts.debug?.(`mcp seed failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
