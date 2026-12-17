import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyBoxInstructions,
  BOX_INSTRUCTIONS_BEGIN,
  BOX_INSTRUCTIONS_END,
  BOX_INSTRUCTIONS_FILE,
  BOX_INSTRUCTIONS_ANTIGRAVITY_FILE,
  boxInstructionsProgramForTest,
  boxInstructionsScript,
  checkBoxInstructions,
  BOX_INSTRUCTIONS_EXTENSION_REL,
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

  describe('opencode and pi', () => {
    const home = () => join(root, 'home/vscode');
    const alone = () => join(root, BOX_INSTRUCTIONS_FILE);
    const ocJson = () => join(home(), '.config/opencode/opencode.json');
    const piExt = () => join(home(), '.pi/agent', BOX_INSTRUCTIONS_EXTENSION_REL);
    beforeEach(() => mkdirSync(home(), { recursive: true }));

    it('keeps the text alone in a box-local file, removed when there is none', () => {
      run('alone rule');
      const t = readFileSync(alone(), 'utf8');
      expect(t.startsWith('## Your own instructions\n')).toBe(true);
      expect(t).toContain('alone rule');
      expect(t).not.toContain('agentbox:box-instructions');
      run(null);
      expect(existsSync(alone())).toBe(false);
    });

    it("lists the file in opencode's instructions after the person's own, and takes only its entry back", () => {
      mkdirSync(join(home(), '.config/opencode'), { recursive: true });
      writeFileSync(ocJson(), JSON.stringify({ mcp: { a: 1 }, instructions: ['mine.md'] }));
      expect(run('oc rule')).toContain('opencode=set');
      expect(JSON.parse(readFileSync(ocJson(), 'utf8'))).toEqual({
        mcp: { a: 1 },
        instructions: ['mine.md', BOX_INSTRUCTIONS_FILE],
      });
      run('oc rule');
      expect(JSON.parse(readFileSync(ocJson(), 'utf8')).instructions).toHaveLength(2);
      expect(run(null)).toContain('opencode=cleared');
      expect(JSON.parse(readFileSync(ocJson(), 'utf8'))).toEqual({
        mcp: { a: 1 },
        instructions: ['mine.md'],
      });
    });

    it('creates the opencode config in an opencode box, and removes it when only ours was in it', () => {
      mkdirSync(join(home(), '.local/share/opencode'), { recursive: true });
      run('oc rule');
      expect(JSON.parse(readFileSync(ocJson(), 'utf8'))).toEqual({
        instructions: [BOX_INSTRUCTIONS_FILE],
      });
      run(null);
      expect(existsSync(ocJson())).toBe(false);
    });

    it('leaves opencode alone in a box without it, and a config it cannot parse', () => {
      expect(run('rule')).not.toContain('opencode');
      expect(existsSync(join(home(), '.config'))).toBe(false);
      mkdirSync(join(home(), '.config/opencode'), { recursive: true });
      writeFileSync(ocJson(), '{ // jsonc\n}');
      expect(run('rule')).toContain('opencode=skipped');
      expect(readFileSync(ocJson(), 'utf8')).toBe('{ // jsonc\n}');
      writeFileSync(ocJson(), '{}');
      run(null);
      expect(readFileSync(ocJson(), 'utf8')).toBe('{}');
    });

    it("installs pi's extension, which appends the box-local file to pi's own prompt", async () => {
      mkdirSync(join(home(), '.pi/agent'), { recursive: true });
      expect(run('pi rule')).toContain('pi=set');
      const src = readFileSync(piExt(), 'utf8');
      // The extension holds no text: a shared docker volume serves every box.
      expect(src).not.toContain('pi rule');
      // Load it with the path pointed at this test's file, and drive the hook.
      const mod = join(root, 'ext.mjs');
      writeFileSync(mod, src.split(BOX_INSTRUCTIONS_FILE).join(alone()));
      const ext = (await import(mod)) as {
        default: (pi: {
          on: (e: string, h: (ev: { systemPrompt: string }) => unknown) => void;
        }) => void;
      };
      let hook: ((ev: { systemPrompt: string }) => unknown) | undefined;
      ext.default({ on: (e, h) => (e === 'before_agent_start' ? (hook = h) : undefined) });
      const out = hook?.({ systemPrompt: 'BASE + APPEND_SYSTEM' }) as { systemPrompt: string };
      expect(out.systemPrompt.startsWith('BASE + APPEND_SYSTEM\n\n## Your own instructions')).toBe(
        true,
      );
      expect(out.systemPrompt).toContain('pi rule');
      run(null);
      expect(existsSync(piExt())).toBe(true);
      expect(hook?.({ systemPrompt: 'BASE' })).toBeUndefined();
    });

    it('leaves pi alone in a box without it', () => {
      expect(run('rule')).not.toContain('pi=');
      expect(existsSync(join(home(), '.pi'))).toBe(false);
    });

    describe('antigravity', () => {
      const rules = () => join(home(), '.gemini/AGENTS.md');
      const agyText = () => join(root, BOX_INSTRUCTIONS_ANTIGRAVITY_FILE);
      const include = `@[AgentBox box instructions](${BOX_INSTRUCTIONS_ANTIGRAVITY_FILE})`;

      it('writes the text box-local and an include of it beside the user rules', () => {
        mkdirSync(join(home(), '.gemini/antigravity-cli'), { recursive: true });
        writeFileSync(rules(), 'my own rule\n');
        expect(run('agy rule')).toContain('antigravity=set');
        const r = readFileSync(rules(), 'utf8');
        // The shared volume file holds no text, only the include.
        expect(r).not.toContain('agy rule');
        expect(r.startsWith('my own rule\n\n')).toBe(true);
        expect(r).toContain(include);
        expect(readFileSync(agyText(), 'utf8')).toContain('agy rule');
        run('agy rule');
        expect(readFileSync(rules(), 'utf8').split(include)).toHaveLength(2);
      });

      it('keeps the include and an empty text when there is none', () => {
        mkdirSync(join(home(), '.gemini/antigravity-cli'), { recursive: true });
        run('agy rule');
        expect(run(null)).toContain('antigravity=cleared');
        // agy leaves a dangling include's raw line in the prompt.
        expect(readFileSync(agyText(), 'utf8')).toBe('');
        expect(readFileSync(rules(), 'utf8')).toContain(include);
      });

      it('leaves a box without agy alone, even with the ~/.gemini/config ctl writes', () => {
        expect(run('rule')).not.toContain('antigravity');
        expect(existsSync(join(home(), '.gemini'))).toBe(false);
        mkdirSync(join(home(), '.gemini/config'), { recursive: true });
        expect(run('rule')).not.toContain('antigravity');
        expect(existsSync(rules())).toBe(false);
        expect(existsSync(agyText())).toBe(false);
      });
    });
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
