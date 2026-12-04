// A person's own box instructions: free Markdown appended to the box system
// prompt of every box they own (docs/agents.md, "Your own box instructions").
//
// Pure: validation, the markers, and the in-box program that writes the text.
// Where the text is stored and whose a box gets live in @agentbox/sandbox-core
// (`box-instructions-store.ts`); who runs the program is the provider's create,
// a reassign step and the on-demand apply.

/** Upper bound on the text, in UTF-8 bytes. */
export const BOX_INSTRUCTIONS_MAX_BYTES = 16 * 1024;

/** Markers around the appended block in a Markdown file. */
export const BOX_INSTRUCTIONS_BEGIN = '<!-- agentbox:box-instructions:begin -->';
export const BOX_INSTRUCTIONS_END = '<!-- agentbox:box-instructions:end -->';
/** The same markers as TOML comment lines (`/etc/codex/config.toml`). */
const TOML_BEGIN = '# agentbox:box-instructions:begin';
const TOML_END = '# agentbox:box-instructions:end';

export const BOX_INSTRUCTIONS_HEADING = '## Your own instructions';
const BOX_INSTRUCTIONS_INTRO =
  'The person who owns this box set these in their AgentBox settings. Follow them together with the box facts above; where the two disagree, the box facts describe how this box actually works.';

/** Printed by the in-box program on success, followed by what it did per file. */
export const BOX_INSTRUCTIONS_DONE_MARKER = 'agentbox-box-instructions:';

export type BoxInstructionsCheck =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

/**
 * Normalize and check a person's text. `null`, `''` or whitespace only means
 * "none" (`value: null`). Plain text only: no control characters but tab and
 * newline (CRLF and CR become LF), at most {@link BOX_INSTRUCTIONS_MAX_BYTES},
 * and never a marker of ours, which would let the text end its own block.
 */
export function checkBoxInstructions(raw: unknown, field = 'text'): BoxInstructionsCheck {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: `${field} must be a string or null` };
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (text.length === 0) return { ok: true, value: null };
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) {
    return { ok: false, error: `${field} must be plain text (no control characters)` };
  }
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > BOX_INSTRUCTIONS_MAX_BYTES) {
    return {
      ok: false,
      error: `${field} is ${String(bytes)} bytes; the limit is ${String(BOX_INSTRUCTIONS_MAX_BYTES)} (16 KiB)`,
    };
  }
  if (text.includes('agentbox:box-instructions:')) {
    return { ok: false, error: `${field} must not contain "agentbox:box-instructions:"` };
  }
  return { ok: true, value: text };
}

/** The block as it lands in `/etc/claude-code/CLAUDE.md`. */
export function boxInstructionsBlock(text: string): string {
  return `${BOX_INSTRUCTIONS_BEGIN}\n${BOX_INSTRUCTIONS_HEADING}\n\n${BOX_INSTRUCTIONS_INTRO}\n\n${text}\n${BOX_INSTRUCTIONS_END}\n`;
}

/**
 * The program the box runs (node, as root). argv: base64 text (empty = none),
 * then an optional root prefix a test points at a temp dir.
 *
 * - `/etc/claude-code/CLAUDE.md`: any earlier block is removed and the new one
 *   appended after the provider's text. An empty text only removes, so a box
 *   built from another person's checkpoint loses their block.
 * - `/etc/codex/config.toml`: codex's box-local system layer, never the shared
 *   docker config volume. A marked `developer_instructions` key, first in the
 *   file so it stays top-level; left alone when the file already sets one.
 * - `/workspace/.agentbox/AGENTS.md` (openclaw's copy of the box facts, made on
 *   every supervisor start): the block replaced in place, so a running bot
 *   sees the change without a restart.
 *
 * Each rewrite is atomic and keeps the file's mode and owner.
 */
function boxInstructionsProgram(): string {
  const c = JSON.stringify;
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const text = Buffer.from(process.argv[2] || '', 'base64').toString('utf8');",
    "const root = process.argv[3] || '';",
    `const BEGIN = ${c(BOX_INSTRUCTIONS_BEGIN)}, END = ${c(BOX_INSTRUCTIONS_END)};`,
    `const TB = ${c(TOML_BEGIN)}, TE = ${c(TOML_END)};`,
    `const HEADING = ${c(BOX_INSTRUCTIONS_HEADING)}, INTRO = ${c(BOX_INSTRUCTIONS_INTRO)};`,
    "const CLAUDE = root + '/etc/claude-code/CLAUDE.md';",
    "const CODEX = root + '/etc/codex/config.toml';",
    "const OPENCLAW = root + '/workspace/.agentbox/AGENTS.md';",
    "const OPENCLAW_SENTINEL = '<!-- agentbox:box-facts';",
    'function read(f) {',
    "  try { return fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }",
    '}',
    'function write(f, content, mode) {',
    '  let st = null;',
    '  try { st = fs.statSync(f); } catch (e) {}',
    '  fs.mkdirSync(path.dirname(f), { recursive: true });',
    "  const tmp = f + '.agentbox-' + process.pid + '.tmp';",
    '  fs.writeFileSync(tmp, content, { mode: st ? st.mode & 0o7777 : mode });',
    '  if (st) { try { fs.chownSync(tmp, st.uid, st.gid); } catch (e) {} }',
    '  fs.renameSync(tmp, f);',
    '}',
    'function strip(s, b, e) {',
    '  for (;;) {',
    '    const i = s.indexOf(b);',
    '    if (i < 0) return s;',
    '    const j = s.indexOf(e, i);',
    "    const head = s.slice(0, i).replace(/\\n+$/, '\\n');",
    "    const tail = j < 0 ? '' : s.slice(j + e.length).replace(/^\\n+/, '');",
    '    s = head + tail;',
    '  }',
    '}',
    "const block = text ? BEGIN + '\\n' + HEADING + '\\n\\n' + INTRO + '\\n\\n' + text + '\\n' + END + '\\n' : '';",
    "const after = (base) => (base.length > 0 ? base.replace(/\\n*$/, '\\n\\n') : '') + block;",
    'const done = [];',
    // Claude.
    'const claude = read(CLAUDE);',
    "const facts = claude === null ? '' : strip(claude, BEGIN, END);",
    'if (claude === null && !text) {',
    "  done.push('claude=none');",
    '} else {',
    '  const next = text ? after(facts) : facts;',
    '  if (next !== claude) write(CLAUDE, next, 0o644);',
    "  done.push(text ? 'claude=set' : 'claude=cleared');",
    '}',
    // Codex.
    'const codex = read(CODEX);',
    "const codexBase = codex === null ? '' : strip(codex, TB, TE);",
    // Top-level only: the same key inside a `[profiles.x]` table is not it.
    'const topLevel = codexBase.split(/^\\s*\\[/m)[0];',
    'if (text && /^\\s*developer_instructions\\s*=/m.test(topLevel)) {',
    '  if (codex !== null && codexBase !== codex) write(CODEX, codexBase, 0o644);',
    "  done.push('codex=skipped(developer_instructions already set)');",
    '} else if (text) {',
    "  const dev = HEADING + '\\n\\n' + INTRO + '\\n\\n' + text;",
    "  const next = TB + '\\ndeveloper_instructions = ' + JSON.stringify(dev) + '\\n' + TE + '\\n' + (codexBase.length > 0 ? '\\n' + codexBase : '');",
    '  if (next !== codex) write(CODEX, next, 0o644);',
    "  done.push('codex=set');",
    '} else if (codex !== null && codexBase !== codex) {',
    '  if (codexBase.trim().length === 0) fs.unlinkSync(CODEX);',
    '  else write(CODEX, codexBase, 0o644);',
    "  done.push('codex=cleared');",
    '} else {',
    "  done.push('codex=none');",
    '}',
    // openclaw: only our own generated file.
    'const claw = read(OPENCLAW);',
    'if (claw !== null && claw.startsWith(OPENCLAW_SENTINEL)) {',
    '  let base = strip(claw, BEGIN, END);',
    '  let next = base;',
    '  if (text) {',
    '    const f = facts.replace(/\\s+$/, "");',
    '    const at = f.length > 0 ? base.indexOf(f) : -1;',
    '    if (at >= 0) {',
    '      const cut = at + f.length;',
    "      next = base.slice(0, cut) + '\\n\\n' + block + base.slice(cut).replace(/^\\n+/, '');",
    '    } else {',
    '      next = after(base);',
    '    }',
    '  }',
    '  if (next !== claw) write(OPENCLAW, next, 0o644);',
    "  done.push(text ? 'openclaw=set' : 'openclaw=cleared');",
    '}',
    `process.stdout.write(${c(BOX_INSTRUCTIONS_DONE_MARKER)} + ' ' + done.join(' ') + '\\n');`,
  ].join('\n');
}

const HEREDOC_END = 'AGENTBOX_BOX_INSTRUCTIONS_EOF';

/**
 * The `sh` script that writes `text` (null = none, which removes any block)
 * into the box. Runs as `vscode` or root: node itself runs as root, through
 * `sudo -n` when needed, because `/etc` is root's. The text travels as one
 * base64 argument, so nothing in it reaches a shell.
 */
export function boxInstructionsScript(text: string | null): string {
  const b64 = text ? Buffer.from(text, 'utf8').toString('base64') : '';
  return [
    'NODE=$(command -v node 2>/dev/null || true)',
    'if [ -z "$NODE" ]; then for n in /usr/local/bin/node /usr/bin/node; do [ -x "$n" ] && NODE=$n && break; done; fi',
    '[ -n "$NODE" ] || { echo "node not found in the box" >&2; exit 127; }',
    'P=$(mktemp /tmp/agentbox-box-instructions.XXXXXX) || exit 1',
    `cat > "$P" <<'${HEREDOC_END}'`,
    boxInstructionsProgram(),
    HEREDOC_END,
    `if [ "$(id -u)" = 0 ]; then "$NODE" "$P" '${b64}'; else sudo -n "$NODE" "$P" '${b64}'; fi`,
    'rc=$?',
    'rm -f "$P"',
    'exit $rc',
  ].join('\n');
}

/** {@link boxInstructionsScript} as an exec argv. */
export function boxInstructionsArgv(text: string | null): string[] {
  return ['sh', '-c', boxInstructionsScript(text)];
}

/** The program alone, for a test that runs it against a temp root. */
export const boxInstructionsProgramForTest = boxInstructionsProgram;

export interface BoxInstructionsExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Run the script through `exec` and say what happened, in one line. Throws on
 * a failed run; callers decide whether that fails their operation.
 */
export async function applyBoxInstructions(
  exec: (argv: string[]) => Promise<BoxInstructionsExecResult>,
  text: string | null,
): Promise<string> {
  const r = await exec(boxInstructionsArgv(text));
  const line = r.stdout.split('\n').find((l) => l.startsWith(BOX_INSTRUCTIONS_DONE_MARKER));
  if (r.exitCode !== 0 || !line) {
    const why = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ');
    throw new Error(
      `could not write the box instructions (exit ${String(r.exitCode)})${why ? `: ${why}` : ''}`,
    );
  }
  return line.slice(BOX_INSTRUCTIONS_DONE_MARKER.length).trim();
}
