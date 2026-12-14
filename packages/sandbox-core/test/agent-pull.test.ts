import { BOX_INSTRUCTIONS_EXTENSION_REL } from '@agentbox/core';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  categoryInventoryScript,
  claudeInventoryScript,
  computeClaudePullPlan,
  flatInventoryScript,
  makeRecordingTransport,
  isSafePullName,
  parseClaudeInventory,
  parseFlatInventory,
  pullClaudeExtrasViaTransport,
  pullFlatConfigViaTransport,
  resolveAgentSpec,
  type RecordingSyncTransport,
} from '../src/index.js';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');

/**
 * The recording transport only records; the pull code chmods auth files after
 * `pullFile`, so materialize an empty host file like a real transport would.
 */
function materializePullFile(t: RecordingSyncTransport): void {
  const orig = t.pullFile.bind(t);
  t.pullFile = async (boxSrcPath: string, hostDestPath: string) => {
    await orig(boxSrcPath, hostDestPath);
    await writeFile(hostDestPath, '');
  };
}

describe('parseClaudeInventory', () => {
  it('parses DIR/PLUGIN/JSON lines and tolerates junk', () => {
    const stdout = [
      'DIR skills my-skill',
      'DIR agents reviewer',
      'DIR commands deploy now', // name with a space
      'PLUGIN mkt/plug',
      `JSON known_marketplaces ${b64({ mkt: { source: 's' } })}`,
      'JSON broken not-base64!!!',
      'garbage line',
      '',
    ].join('\n');
    const inv = parseClaudeInventory(stdout);
    expect(inv.dirs['skills']).toEqual(['my-skill']);
    expect(inv.dirs['agents']).toEqual(['reviewer']);
    expect(inv.dirs['commands']).toEqual(['deploy now']);
    expect(inv.plugins).toEqual(['mkt/plug']);
    expect(inv.registries['known_marketplaces']).toEqual({ mkt: { source: 's' } });
    expect(inv.registries['broken']).toBeUndefined();
  });
});

describe('claudeInventoryScript', () => {
  it('roots every probe at the given src dir', () => {
    const script = claudeInventoryScript('/home/vscode/.claude');
    expect(script).toContain('"/home/vscode/.claude/$cat"');
    expect(script).toContain('/home/vscode/.claude/plugins/cache');
    expect(script).not.toContain('"/src');
  });
});

describe('computeClaudePullPlan', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agent-pull-home-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('is additive: host items are never new, agentbox- skills excluded', async () => {
    await mkdir(join(home, '.claude', 'skills', 'existing'), { recursive: true });
    const plan = await computeClaudePullPlan(
      {
        dirs: { skills: ['existing', 'fresh', 'agentbox-setup'], agents: [], commands: [] },
        plugins: [],
        registries: {},
      },
      { hostHome: home },
    );
    expect(plan.newItems).toEqual([{ category: 'skills', name: 'fresh' }]);
    expect(plan.copyRels).toEqual(['skills/fresh']);
    expect(plan.mergedRegistries).toEqual([]);
  });

  it('computes plugin cache deltas and registry merges', async () => {
    await mkdir(join(home, '.claude', 'plugins', 'cache', 'mkt', 'have'), { recursive: true });
    await writeFile(
      join(home, '.claude', 'plugins', 'known_marketplaces.json'),
      JSON.stringify({ mkt: { source: 'host' } }),
    );
    const plan = await computeClaudePullPlan(
      {
        dirs: { skills: [], agents: [], commands: [] },
        plugins: ['mkt/have', 'mkt/new'],
        registries: {
          known_marketplaces: {
            mkt: { source: 'box-should-not-win' },
            other: { source: 'box' },
          },
        },
      },
      { hostHome: home },
    );
    expect(plan.newItems).toEqual([{ category: 'plugins', name: 'mkt/new' }]);
    expect(plan.copyRels).toEqual(['plugins/cache/mkt/new']);
    expect(plan.mergedRegistries).toEqual(['known_marketplaces.json']);
    const merged = plan.mergedMarkets.data as Record<string, { source: string }>;
    expect(merged['mkt']!.source).toBe('host'); // host wins
    expect(merged['other']!.source).toBe('box');
  });
});

describe('pullClaudeExtrasViaTransport', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agent-pull-home-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('pulls only new items and writes merged registries', async () => {
    const stdout = [
      'DIR skills fresh',
      `JSON known_marketplaces ${b64({ mkt: { source: 'box' } })}`,
    ].join('\n');
    const t = makeRecordingTransport({ execResult: () => ({ exitCode: 0, stdout, stderr: '' }) });
    const result = await pullClaudeExtrasViaTransport(t, { hostHome: home });
    expect(result.newItems).toEqual([{ category: 'skills', name: 'fresh' }]);
    expect(result.mergedRegistries).toEqual(['known_marketplaces.json']);
    const pulls = t.ops.filter((o) => o.op === 'pullTree');
    expect(pulls).toHaveLength(1);
    expect(pulls[0]!.args['boxSrcDir']).toBe('/home/vscode/.claude/skills/fresh');
    expect(pulls[0]!.args['hostDestDir']).toBe(join(home, '.claude', 'skills', 'fresh'));
    const registry = JSON.parse(
      await readFile(join(home, '.claude', 'plugins', 'known_marketplaces.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(registry['mkt']).toEqual({ source: 'box' });
  });

  it('dry-run computes the delta without any pull or write', async () => {
    const t = makeRecordingTransport({
      execResult: () => ({ exitCode: 0, stdout: 'DIR skills fresh', stderr: '' }),
    });
    const result = await pullClaudeExtrasViaTransport(t, { hostHome: home, dryRun: true });
    expect(result.newItems).toHaveLength(1);
    expect(t.ops.filter((o) => o.op !== 'exec')).toHaveLength(0);
  });

  it('throws on a failed inventory exec', async () => {
    const t = makeRecordingTransport({
      execResult: () => ({ exitCode: 1, stdout: '', stderr: 'boom' }),
    });
    await expect(pullClaudeExtrasViaTransport(t, { hostHome: home })).rejects.toThrow('boom');
  });
});

describe('flat inventory (codex/opencode)', () => {
  it('script probes each group dir and tags FILE vs DIR', () => {
    const script = flatInventoryScript({
      data: { dir: '/d', items: ['auth.json'] },
      config: { dir: '/d/config', items: ['skills'] },
    });
    expect(script).toContain('"/d/$f"');
    expect(script).toContain('"/d/config/$f"');
    expect(script).toContain('data DIR');
    expect(script).toContain('config FILE');
  });

  it('parse keeps only well-formed lines', () => {
    expect(parseFlatInventory('codex FILE auth.json\ncodex DIR prompts\nnoise\nx y z w\n')).toEqual(
      [
        { group: 'codex', kind: 'file', name: 'auth.json' },
        { group: 'codex', kind: 'dir', name: 'prompts' },
      ],
    );
  });
});

describe('pullFlatConfigViaTransport — pi', () => {
  it("never offers agentbox's own extensions back to the PC", async () => {
    const home = await mkdtemp(join(tmpdir(), 'agent-pull-pi-'));
    try {
      const stdout = [
        'extensions FILE agentbox-state.js',
        'extensions FILE agentbox-box-instructions.js',
        'extensions FILE mine.js',
      ].join('\n');
      const t = makeRecordingTransport({ execResult: () => ({ exitCode: 0, stdout, stderr: '' }) });
      const result = await pullFlatConfigViaTransport('pi', t, { hostHome: home, dryRun: true });
      expect(result.newItems).toEqual(['extensions/mine.js']);
      // The row and the in-box program name the same file.
      expect(resolveAgentSpec('pi').ownedFiles).toContain(BOX_INSTRUCTIONS_EXTENSION_REL);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('pullFlatConfigViaTransport — codex (one root)', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agent-pull-home-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('skips items already on the host (additive)', async () => {
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(home, '.codex', 'config.toml'), 'host');
    // The group is the one the SPEC declares (`data`), not a per-agent literal —
    // that is what the generic derives the box dir and host dir from.
    const stdout = 'data FILE config.toml\ndata FILE auth.json\ndata DIR prompts';
    const t = makeRecordingTransport({ execResult: () => ({ exitCode: 0, stdout, stderr: '' }) });
    materializePullFile(t);
    const result = await pullFlatConfigViaTransport('codex', t, { hostHome: home });
    expect(result.newItems).toEqual(['auth.json', 'prompts']);
    expect(t.ops.filter((o) => o.op === 'pullFile')).toHaveLength(1);
    expect(t.ops.filter((o) => o.op === 'pullTree')).toHaveLength(1);
    expect(await readFile(join(home, '.codex', 'config.toml'), 'utf8')).toBe('host');
  });

  it('leaves the login behind for a box on a named account (excludeCredential)', async () => {
    const stdout = 'data FILE config.toml\ndata FILE auth.json\ndata DIR prompts';
    const t = makeRecordingTransport({ execResult: () => ({ exitCode: 0, stdout, stderr: '' }) });
    materializePullFile(t);
    const result = await pullFlatConfigViaTransport('codex', t, {
      hostHome: home,
      excludeCredential: true,
    });
    expect(result.newItems).toEqual(['config.toml', 'prompts']);
    const exec = t.ops.find((o) => o.op === 'exec');
    expect((exec?.args.cmd as string[]).join(' ')).not.toContain('auth.json');
  });
});

/**
 * The two functions this replaced were the same body differing only in the
 * group->root mapping, which `AgentPullSpec` already documented: `data` is
 * `staticPaths[0]`, any other group is that dir plus the entry whose
 * `relocToSubpath` matches. Opencode is the two-root case, so it is what proves
 * the derivation rather than a hardcoded pair.
 */
describe('pullFlatConfigViaTransport — opencode (two roots, derived)', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agent-pull-home-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('routes data vs config groups to their host dirs', async () => {
    const stdout = 'data FILE auth.json\nconfig DIR skills';
    const t = makeRecordingTransport({ execResult: () => ({ exitCode: 0, stdout, stderr: '' }) });
    materializePullFile(t);
    const result = await pullFlatConfigViaTransport('opencode', t, { hostHome: home });
    expect(result.newItems).toEqual(['auth.json', 'config/skills']);
    const file = t.ops.find((o) => o.op === 'pullFile');
    expect(file!.args['boxSrcPath']).toBe('/home/vscode/.local/share/opencode/auth.json');
    expect(file!.args['hostDestPath']).toBe(join(home, '.local', 'share', 'opencode', 'auth.json'));
    const tree = t.ops.find((o) => o.op === 'pullTree');
    expect(tree!.args['boxSrcDir']).toBe('/home/vscode/.local/share/opencode/config/skills');
    expect(tree!.args['hostDestDir']).toBe(join(home, '.config', 'opencode', 'skills'));
  });
});

describe('the pull default covers an agent with only a registry row', () => {
  /**
   * The point of the hook having a data-driven default: a new agent declares
   * `pull.items` and gets a working `agentbox download` with no code. `example`
   * is the canary — it has a spec row and no pull implementation anywhere.
   */
  it('pulls the demo agent from its declaration alone', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agent-pull-example-'));
    try {
      const t = makeRecordingTransport({
        execResult: () => ({ exitCode: 0, stdout: 'data FILE auth.json', stderr: '' }),
      });
      materializePullFile(t);
      const result = await pullFlatConfigViaTransport('example', t, { hostHome: home });
      expect(result.newItems).toEqual(['auth.json']);
      // ...into the host dir its own staticPaths row names.
      expect(await readFile(join(home, '.agentbox-example', 'auth.json'), 'utf8')).toBeTypeOf(
        'string',
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('inventories declared CATEGORIES even for an agent with no flat items', async () => {
    // Claude declares `categories` and no `items`. This used to assert the
    // default did nothing at all for it; the default now covers the category
    // shape too, which is what lets an agent whose config is directories of
    // independent items (pi's skills/extensions/prompts/themes) get a working
    // `download` from data alone.
    //
    // Production is unaffected either way: claude registers its own
    // `AgentPullModule` (category children PLUS a JSON registry merge and a
    // container->host path rewrite), so `agentPull('claude', …)` never reaches
    // this function. The call here is direct.
    const t = makeRecordingTransport({
      execResult: () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    expect(await pullFlatConfigViaTransport('claude', t, {})).toEqual({ newItems: [] });
    const execs = t.ops.filter((o) => o.op === 'exec');
    expect(execs).toHaveLength(1);
    // Exactly the declared categories, and nothing that looks like a flat list.
    const script = JSON.stringify(execs[0]);
    for (const cat of resolveAgentSpec('claude').pull?.categories ?? []) {
      expect(script).toContain(`/${cat}`);
    }
  });

  it('runs no inventory when the agent declares neither items nor categories', async () => {
    // The early return is the guard against a pointless `exec` round-trip into
    // the box. No built-in has an empty `pull`, so this drives the condition
    // through the script builders it gates: both empty means no script.
    expect(flatInventoryScript({})).toBe('true');
    expect(categoryInventoryScript({})).toBe('true');
  });
});

describe('inventory names from the box', () => {
  it('drops names that would leave the host config dir', () => {
    const inv = parseClaudeInventory(
      [
        'DIR skills ok-skill',
        'DIR skills ../../../../home/u/.ssh',
        'DIR skills ..',
        'DIR agents a/b',
        'PLUGIN market/plugin',
        'PLUGIN ../x',
        'PLUGIN m/p/q',
        'PLUGIN m/..',
      ].join('\n'),
    );
    expect(inv.dirs.skills).toEqual(['ok-skill']);
    expect(inv.dirs.agents).toEqual([]);
    expect(inv.plugins).toEqual(['market/plugin']);
    expect(
      parseFlatInventory('data FILE auth.json\ndata DIR ../../etc\ndata FILE ..\n').map(
        (e) => e.name,
      ),
    ).toEqual(['auth.json']);
    expect(isSafePullName('a\\b')).toBe(false);
    expect(isSafePullName('name with space')).toBe(true);
  });
});
