// AgentBox state reporting for Antigravity (`agy`).
//
// agy runs this as its `title` command (set in the box-only `--settings`): on
// every state change it pipes a snake_case JSON payload on stdin and shows
// stdout as the terminal title. This maps the payload to
// `agentbox-ctl agent-state antigravity <state> --capture-session`, which
// publishes the state to the host relay (what `agentbox ls`, the hub and the
// tray read) and records the session id for history and resume.
//
// WHY THE TITLE COMMAND AND NOT hooks.json. "Waiting for approval" exists only
// here (`agent_state: "tool_use"` with `tool_confirmation_pending: true`); no
// hook reports it (measured on 1.5.32 and 1.6.0). The same payload carries
// `working` and `idle`, so hooks would add nothing, and seeding none leaves the
// user's own `hooks.json` untouched.
//
// Seeded from the image-baked copy at
// /usr/local/share/agentbox/antigravity-agentbox-state.cjs into
// `~/.gemini/antigravity-cli/agentbox-state.cjs` on every create / start, via
// the `seeds` entry on the registry row. `.cjs`: run by plain `node`, with no
// package.json around it to decide the module type.
//
// State machine (measured on 1.6.0; `agent_state` goes authenticating -> idle ->
// working -> tool_use -> working -> idle):
//   working — `working`, or `tool_use` with no confirmation pending.
//   waiting — `tool_use` with `tool_confirmation_pending: true`.
//   idle    — `idle`.
//   anything else (`authenticating`, a state a later release adds) reports
//   nothing.
//
// The payload's `transcript_path` is wrong (it names `~/.gemini/antigravity/`,
// which does not exist; the file is under `antigravity-cli/`), so the path is
// derived from `session_id`.
//
// agy calls this several times per state (about every 300 ms while it
// changes), each a fresh process, so the last delivered report is kept in a
// file and a repeat is dropped. The key includes agy's pid and start time so a
// relaunched agy reports its first state even when it matches the last one
// before the exit.

'use strict';

const { spawn } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

const LAST_FILE = '/tmp/agentbox-antigravity-state';
const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z_.-]{3,127}$/;

/** The activity state for a title payload, or null for one that reports nothing. */
function stateOf(payload) {
  const s = payload && payload.agent_state;
  if (s === 'idle') return 'idle';
  if (s === 'working') return 'working';
  if (s === 'tool_use') return payload.tool_confirmation_pending === true ? 'waiting' : 'working';
  return null;
}

/** `{ id, file }` for the payload's session, or null before the first prompt. */
function sessionOf(payload, home) {
  const id = payload && payload.session_id;
  if (typeof id !== 'string' || !SESSION_ID.test(id)) return null;
  return {
    id,
    file: join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      id,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    ),
  };
}

/**
 * Pure: the report for `payload`, or null. `last` is the key of the previous
 * report; `agyPid` tells one agy process from the next.
 */
function reportFor(payload, last, agyPid, home) {
  const state = stateOf(payload);
  if (!state) return null;
  const session = sessionOf(payload, home);
  const key = `${agyPid}\0${state}\0${session ? session.id : ''}`;
  if (key === last) return null;
  return { state, session, key };
}

/** The terminal title agy shows: the conversation's generated title, if any. */
function titleOf(payload) {
  const t = payload && payload.conversation_title;
  return typeof t === 'string' && t.trim() ? t.trim() : 'Antigravity';
}

/**
 * The agy that ran us, as `<pid>.<start time>`: our parent, or its parent when
 * that is the shell. The start time (clock ticks since boot, `/proc` stat field
 * 22) keeps a relaunched agy that got the same pid (a restarted container
 * hands pids out in the same order, and `/tmp` survives a docker stop) from
 * matching the previous agy's key.
 */
function agyPid() {
  try {
    const statOf = (pid) => {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // "pid (comm) state ppid ... starttime ...": comm may hold spaces.
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return { ppid: rest[1], start: rest[19] };
    };
    let pid = String(process.ppid);
    const comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    if (['sh', 'bash', 'dash'].includes(comm)) pid = statOf(pid).ppid || pid;
    return `${pid}.${statOf(pid).start || ''}`;
  } catch {
    return String(process.ppid);
  }
}

function readLast() {
  try {
    return readFileSync(LAST_FILE, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Send one report and wait for ctl, at most 3 s. Waiting keeps reports in
 * order: agy runs the next title command only after this one exits. `done`
 * gets whether ctl delivered it (exit 0; ctl exits 0 on its own failures too,
 * but a missing ctl or a hang does not).
 */
function send(r, done) {
  let finished = false;
  const finish = (ok) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    done(ok === true);
  };
  const timer = setTimeout(() => finish(false), 3000);
  try {
    const args = ['agent-state', 'antigravity', r.state];
    if (r.session) args.push('--capture-session');
    const p = spawn('agentbox-ctl', args, {
      stdio: [r.session ? 'pipe' : 'ignore', 'ignore', 'ignore'],
    });
    p.on('error', () => finish(false));
    p.on('exit', (code) => finish(code === 0));
    if (r.session) {
      p.stdin.on('error', () => {});
      p.stdin.end(JSON.stringify({ session_id: r.session.id, transcript_path: r.session.file }));
    }
  } catch {
    // A missing agentbox-ctl (an old image, a test env) must never break agy.
    finish(false);
  }
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    raw += c;
  });
  process.stdin.on('end', () => {
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      // Not JSON: still answer a title.
    }
    process.stdout.write(`${titleOf(payload)}\n`);
    const r = reportFor(payload, readLast(), agyPid(), homedir());
    if (!r) return;
    send(r, (ok) => {
      // Marked sent only once delivered, so an undelivered report is retried
      // by agy's next call instead of being dropped as a repeat.
      if (ok) {
        try {
          writeFileSync(LAST_FILE, r.key);
        } catch {
          // Best-effort: without the file the next call reports again.
        }
      }
      process.exit(0);
    });
  });
}

if (require.main === module) main();

module.exports = { reportFor, stateOf, sessionOf, titleOf };
