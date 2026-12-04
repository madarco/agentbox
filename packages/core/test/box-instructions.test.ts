import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyBoxInstructions,
  BOX_INSTRUCTIONS_BEGIN,
  BOX_INSTRUCTIONS_END,
  boxInstructionsProgramForTest,
  boxInstructionsScript,
  checkBoxInstructions,
} from '../src/box-instructions.js';

describe('checkBoxInstructions', () => {
  it('treats null, empty and whitespace as none', () => {
    expect(checkBoxInstructions(null)).toEqual({ ok: true, value: null });
    expect(checkBoxInstructions('   \n\t ')).toEqual({ ok: true, value: null });
  });

  it('normalizes line endings and trims', () => {
    expect(checkBoxInstructions('\r\n- one\r\n- two\r\n')).toEqual({
      ok: true,
      value: '- one\n- two',
    });
  });

  it('refuses control characters, the markers and anything over 16 KiB', () => {
    expect(checkBoxInstructions('a\u0007b').ok).toBe(false);
    expect(checkBoxInstructions(`x ${BOX_INSTRUCTIONS_END} y`).ok).toBe(false);
    expect(checkBoxInstructions('a'.repeat(16 * 1024)).ok).toBe(true);
    expect(checkBoxInstructions('a'.repeat(16 * 1024 + 1)).ok).toBe(false);
    // Bytes, not characters.
    expect(checkBoxInstructions('é'.repeat(8 * 1024 + 1)).ok).toBe(false);
    expect(checkBoxInstructions(42).ok).toBe(false);
  });
});

describe('the in-box program', () => {
  let root: string;
  let prog: string;
  const facts = '# Box facts\n\nYou are in a box.\n';
  const claudeMd = () => join(root, 'etc/claude-code/CLAUDE.md');
  const codexToml = () => join(root, 'etc/codex/config.toml');
  const clawMd = () => join(root, 'workspace/.agentbox/AGENTS.md');

  function run(text: string | null): string {
    const b64 = text ? Buffer.from(text).toString('base64') : '';
    return execFileSync(process.execPath, [prog, b64, root], { encoding: 'utf8' });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'abx-bi-'));
    prog = join(root, 'prog.cjs');
    writeFileSync(prog, boxInstructionsProgramForTest());
    mkdirSync(join(root, 'etc/claude-code'), { recursive: true });
    writeFileSync(claudeMd(), facts);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('appends the block after the provider text, under a heading', () => {
    const out = run('- run builds one at a time');
    expect(out).toContain('claude=set');
    const md = readFileSync(claudeMd(), 'utf8');
    expect(md.startsWith(facts)).toBe(true);
    expect(md).toContain(`${BOX_INSTRUCTIONS_BEGIN}\n## Your own instructions\n`);
    expect(md.trimEnd().endsWith(`- run builds one at a time\n${BOX_INSTRUCTIONS_END}`)).toBe(true);
  });

  it('replaces rather than stacks, and is idempotent', () => {
    run('first rule');
    run('second rule');
    const once = readFileSync(claudeMd(), 'utf8');
    run('second rule');
    const md = readFileSync(claudeMd(), 'utf8');
    expect(md).toBe(once);
    expect(md).not.toContain('first rule');
    expect(md.split(BOX_INSTRUCTIONS_BEGIN)).toHaveLength(2);
  });

  it('an empty text restores the provider text exactly', () => {
    run('someone else');
    expect(run(null)).toContain('claude=cleared');
    expect(readFileSync(claudeMd(), 'utf8')).toBe(facts);
  });

  it('gives codex the text as a top-level developer_instructions in its box-local file', () => {
    mkdirSync(join(root, 'etc/codex'), { recursive: true });
    writeFileSync(codexToml(), '[mcp_servers.x]\ncommand = "y"\n');
    run('say "hi" \\ twice');
    const toml = readFileSync(codexToml(), 'utf8');
    const first = toml.split('\n')[1] ?? '';
    expect(first.startsWith('developer_instructions = ')).toBe(true);
    expect(JSON.parse(first.slice('developer_instructions = '.length))).toContain(
      'say "hi" \\ twice',
    );
    expect(toml).toContain('[mcp_servers.x]');
    run(null);
    expect(readFileSync(codexToml(), 'utf8')).toBe('[mcp_servers.x]\ncommand = "y"\n');
  });

  it('creates the codex file only while it has something to hold', () => {
    run('rule');
    expect(existsSync(codexToml())).toBe(true);
    run(null);
    expect(existsSync(codexToml())).toBe(false);
  });

  it('leaves a codex file that already sets developer_instructions', () => {
    mkdirSync(join(root, 'etc/codex'), { recursive: true });
    writeFileSync(codexToml(), 'developer_instructions = "managed"\n');
    expect(run('rule')).toContain('codex=skipped');
    expect(readFileSync(codexToml(), 'utf8')).toBe('developer_instructions = "managed"\n');
  });

  it('a developer_instructions inside a table is not the top-level one', () => {
    mkdirSync(join(root, 'etc/codex'), { recursive: true });
    writeFileSync(codexToml(), '[profiles.work]\ndeveloper_instructions = "work"\n');
    expect(run('rule')).toContain('codex=set');
    const toml = readFileSync(codexToml(), 'utf8');
    expect(toml.split('\n')[1]?.startsWith('developer_instructions = ')).toBe(true);
    expect(toml).toContain('[profiles.work]\ndeveloper_instructions = "work"');
  });

  it("updates openclaw's generated copy in place, before the identity nudge", () => {
    mkdirSync(join(root, 'workspace/.agentbox'), { recursive: true });
    const sentinel = '<!-- agentbox:box-facts (generated every boot; edit AGENTS.md instead) -->';
    writeFileSync(clawMd(), `${sentinel}\n\n${facts}NUDGE`);
    run('claw rule');
    const md = readFileSync(clawMd(), 'utf8');
    expect(md.indexOf('claw rule')).toBeGreaterThan(md.indexOf('You are in a box.'));
    expect(md.indexOf('claw rule')).toBeLessThan(md.indexOf('NUDGE'));
    run(null);
    expect(readFileSync(clawMd(), 'utf8')).not.toContain('claw rule');
    expect(readFileSync(clawMd(), 'utf8')).toContain('NUDGE');
  });

  it("never touches a workspace AGENTS.md that is not openclaw's own", () => {
    mkdirSync(join(root, 'workspace/.agentbox'), { recursive: true });
    writeFileSync(clawMd(), 'the user file');
    run('rule');
    expect(readFileSync(clawMd(), 'utf8')).toBe('the user file');
  });
});

describe('boxInstructionsScript / applyBoxInstructions', () => {
  it('carries the text only as base64, so nothing in it reaches a shell', () => {
    const s = boxInstructionsScript("it's $(rm -rf /) `x`");
    expect(s).not.toContain('$(rm -rf /)');
    expect(s).toContain(Buffer.from("it's $(rm -rf /) `x`").toString('base64'));
  });

  it('runs end to end through sh', async () => {
    const root = mkdtempSync(join(tmpdir(), 'abx-bi-sh-'));
    try {
      // The script writes under /etc; point the program at a temp root by
      // swapping the argument list the script passes to node.
      const script = boxInstructionsScript('via sh').replace(
        /"\$P" '([A-Za-z0-9+/=]*)'/g,
        `"$P" '$1' '${root}'`,
      );
      const summary = await applyBoxInstructions(async () => {
        try {
          const stdout = execFileSync('sh', ['-c', script.replace(/sudo -n /, '')], {
            encoding: 'utf8',
          });
          return { exitCode: 0, stdout, stderr: '' };
        } catch (err) {
          const e = err as { status?: number; stdout?: string; stderr?: string };
          return { exitCode: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
        }
      }, 'via sh');
      expect(summary).toContain('claude=set');
      expect(readFileSync(join(root, 'etc/claude-code/CLAUDE.md'), 'utf8')).toContain('via sh');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws on a failed run', async () => {
    await expect(
      applyBoxInstructions(
        async () => ({ exitCode: 127, stdout: '', stderr: 'node not found' }),
        'x',
      ),
    ).rejects.toThrow(/node not found/);
  });
});
