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
/** The intro in the standalone file opencode and pi read, which has no box facts above it. */
const BOX_INSTRUCTIONS_INTRO_ALONE =
  'The person who owns this box set these in their AgentBox settings. Follow them.';

/**
 * The text alone, box-local, for the agents that read a file of their own
 * (opencode's `instructions`, pi's extension). Absent when the owner has none.
 */
export const BOX_INSTRUCTIONS_FILE = '/etc/agentbox/box-instructions.md';

/**
 * antigravity's copy of the text, box-local. Always present (empty when the
 * owner has none) once agy is in the box, because the include that names it
 * (`~/.gemini/AGENTS.md`) is on the docker volume every box shares, and agy
 * leaves a dangling include's raw line in the prompt (measured, 1.6.0).
 */
export const BOX_INSTRUCTIONS_ANTIGRAVITY_FILE = '/etc/agentbox/antigravity-box-instructions.md';

/**
 * The line agy's global rules file holds: an include of
 * {@link BOX_INSTRUCTIONS_ANTIGRAVITY_FILE}. agy inlines `@[label](/abs/path)`
 * in global rules (not in a workspace's), so the shared file holds no text.
 */
const ANTIGRAVITY_INCLUDE = `@[AgentBox box instructions](${BOX_INSTRUCTIONS_ANTIGRAVITY_FILE})`;

/**
 * pi's extension, relative to pi's agent dir (`~/.pi/agent`); pi's registry
 * row lists it in `ownedFiles`, so a pull never offers it. pi auto-loads
 * every file in `extensions/`; on docker that dir is the `agentbox-pi-config`
 * volume every box shares, so the extension holds no text: it reads the
 * box-local {@link BOX_INSTRUCTIONS_FILE} before each run.
 */
export const BOX_INSTRUCTIONS_EXTENSION_REL = 'extensions/agentbox-box-instructions.js';

/**
 * Appends the box-local file to pi's system prompt. Additive on purpose:
 * `--append-system-prompt` would REPLACE the person's own `APPEND_SYSTEM.md`
 * (measured, pi 1.8.0), and a missing `-e` path stops pi from starting.
 */
const PI_EXTENSION_SOURCE = [
  "// AgentBox: the box owner's own instructions (written by agentbox, do not edit).",
  '// Reads the box-local file on every run, so this one file serves every box that',
  "// shares this folder and each still gets only its own owner's text.",
  "import { readFileSync } from 'node:fs';",
  'export default function (pi) {',
  "  pi.on('before_agent_start', (event) => {",
  "    let text = '';",
  `    try { text = readFileSync(${JSON.stringify(BOX_INSTRUCTIONS_FILE)}, 'utf8').trim(); } catch { return undefined; }`,
  '    if (!text) return undefined;',
  "    return { systemPrompt: event.systemPrompt + '\\n\\n' + text + '\\n' };",
  '  });',
  '}',
  '',
].join('\n');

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
 * - {@link BOX_INSTRUCTIONS_FILE}: the text alone, removed when there is none.
 * - opencode (when its data dir or global config exists): the box-local global
 *   `~/.config/opencode/opencode.json` lists that file in `instructions`.
 *   opencode concatenates `instructions` across config layers, so the person's
 *   own list (on the `OPENCODE_CONFIG_DIR` volume) still applies (measured,
 *   opencode 1.19.6).
 * - pi (when `~/.pi/agent` exists): the extension at
 *   {@link BOX_INSTRUCTIONS_EXTENSION_REL}, which reads that file.
 * - antigravity (when `~/.gemini` exists): {@link BOX_INSTRUCTIONS_ANTIGRAVITY_FILE}
 *   (the text, or empty), and a marked include of it in `~/.gemini/AGENTS.md`,
 *   agy's global rules file beside the user's own `config/AGENTS.md` (agy reads
 *   both, measured). Not `config/AGENTS.md`: that is the user's file, synced from
 *   and pulled back to the PC.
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
    `const ALONE = root + ${c(BOX_INSTRUCTIONS_FILE)};`,
    "const HOME = root + '/home/vscode';",
    "const OC_DATA = HOME + '/.local/share/opencode';",
    "const OC_JSON = HOME + '/.config/opencode/opencode.json';",
    "const PI_DIR = HOME + '/.pi/agent';",
    `const PI_EXT = PI_DIR + '/' + ${c(BOX_INSTRUCTIONS_EXTENSION_REL)};`,
    `const PI_SRC = ${c(PI_EXTENSION_SOURCE)};`,
    `const OC_PATH = ${c(BOX_INSTRUCTIONS_FILE)};`,
    `const INTRO_ALONE = ${c(BOX_INSTRUCTIONS_INTRO_ALONE)};`,
    "const AGY_DIR = HOME + '/.gemini';",
    // agy's own dir: ctl writes ~/.gemini/config files in every box, agy or not.
    "const AGY_CLI_DIR = AGY_DIR + '/antigravity-cli';",
    "const AGY_RULES = AGY_DIR + '/AGENTS.md';",
    `const AGY_TEXT = root + ${c(BOX_INSTRUCTIONS_ANTIGRAVITY_FILE)};`,
    `const AGY_INCLUDE = ${c(ANTIGRAVITY_INCLUDE)};`,
    'const exists = (f) => fs.existsSync(f);',
    // Files under the home are the box user's: new dirs and files get the home's owner.
    'function owned(f, content) {',
    '  const h = fs.statSync(HOME);',
    '  const dirs = [];',
    '  for (let d = path.dirname(f); !exists(d); d = path.dirname(d)) dirs.unshift(d);',
    '  for (const d of dirs) { fs.mkdirSync(d, { mode: 0o755 }); fs.chownSync(d, h.uid, h.gid); }',
    '  const isNew = !exists(f);',
    '  write(f, content, 0o644);',
    '  if (isNew) fs.chownSync(f, h.uid, h.gid);',
    '}',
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
    // The text alone, for opencode and pi.
    'const alone = read(ALONE);',
    "const aloneNext = text ? HEADING + '\\n\\n' + INTRO_ALONE + '\\n\\n' + text + '\\n' : null;",
    'if (aloneNext !== null && aloneNext !== alone) write(ALONE, aloneNext, 0o644);',
    'if (aloneNext === null && alone !== null) fs.unlinkSync(ALONE);',
    // opencode: our path in `instructions`, only when text, nothing else touched.
    'const ocText = read(OC_JSON);',
    'if (ocText !== null || exists(OC_DATA)) {',
    '  let oc = null;',
    "  try { oc = ocText === null || ocText.trim() === '' ? {} : JSON.parse(ocText); } catch (e) { oc = null; }",
    "  if (oc === null || typeof oc !== 'object' || Array.isArray(oc)) {",
    "    done.push('opencode=skipped(opencode.json is not a JSON object)');",
    '  } else {',
    '    const had = Array.isArray(oc.instructions) ? oc.instructions : [];',
    '    const rest = had.filter((x) => x !== OC_PATH);',
    '    const list = text ? rest.concat([OC_PATH]) : rest;',
    '    if (list.length > 0) oc.instructions = list; else delete oc.instructions;',
    '    if (JSON.stringify(list) !== JSON.stringify(had)) {',
    '      if (Object.keys(oc).length === 0) { if (ocText !== null) fs.unlinkSync(OC_JSON); }',
    "      else owned(OC_JSON, JSON.stringify(oc, null, 2) + '\\n');",
    '    }',
    "    done.push(text ? 'opencode=set' : 'opencode=cleared');",
    '  }',
    '}',
    // pi: the extension is generic (it reads ALONE), so it stays when there is no text.
    'if (exists(PI_DIR)) {',
    '  if (read(PI_EXT) !== PI_SRC) owned(PI_EXT, PI_SRC);',
    "  done.push(text ? 'pi=set' : 'pi=cleared');",
    '}',
    // antigravity: the box-local text (empty when none) and the generic include.
    'if (exists(AGY_CLI_DIR) || exists(AGY_TEXT)) {',
    "  const agyText = aloneNext === null ? '' : aloneNext;",
    '  if (read(AGY_TEXT) !== agyText) write(AGY_TEXT, agyText, 0o644);',
    '}',
    'if (exists(AGY_CLI_DIR)) {',
    '  const rules = read(AGY_RULES);',
    "  const rulesBase = rules === null ? '' : strip(rules, BEGIN, END);",
    "  const rulesNext = (rulesBase.length > 0 ? rulesBase.replace(/\\n*$/, '\\n\\n') : '') + BEGIN + '\\n' + AGY_INCLUDE + '\\n' + END + '\\n';",
    '  if (rulesNext !== rules) owned(AGY_RULES, rulesNext);',
    "  done.push(text ? 'antigravity=set' : 'antigravity=cleared');",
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

/** Exit code of {@link boxInstructionsPresentArgv} when some block is in the box. */
const PRESENT_EXIT = 3;

/**
 * An argv that exits {@link PRESENT_EXIT} when the box holds any person's
 * instructions (a marked block in a file the program writes, or the
 * box-local file), 0 when it holds none.
 */
export function boxInstructionsPresentArgv(): string[] {
  const marker = 'agentbox:box-instructions:begin';
  const files = [
    '/etc/claude-code/CLAUDE.md',
    '/etc/codex/config.toml',
    '/workspace/.agentbox/AGENTS.md',
  ];
  return [
    'sh',
    '-c',
    [
      `for f in ${files.join(' ')}; do grep -qsF '${marker}' "$f" && exit ${String(PRESENT_EXIT)}; done`,
      `[ -e ${BOX_INSTRUCTIONS_FILE} ] && exit ${String(PRESENT_EXIT)}`,
      `[ -s ${BOX_INSTRUCTIONS_ANTIGRAVITY_FILE} ] && exit ${String(PRESENT_EXIT)}`,
      'exit 0',
    ].join('; '),
  ];
}

/**
 * Whether the box holds anybody's instructions: true, false, or null when the
 * check itself could not run (a caller that must not leak treats null as true).
 */
export async function boxHoldsInstructions(
  exec: (argv: string[]) => Promise<BoxInstructionsExecResult>,
): Promise<boolean | null> {
  try {
    const r = await exec(boxInstructionsPresentArgv());
    if (r.exitCode === PRESENT_EXIT) return true;
    if (r.exitCode === 0) return false;
    return null;
  } catch {
    return null;
  }
}
