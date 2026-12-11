import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A temp box dir; macOS tmpdir paths stay well under the 103-byte socket limit. */
export function tempBoxDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'vzt-'));
}

type Handler = (req: Record<string, unknown>) => unknown;

/**
 * An in-process stand-in for helper.sock. A handler returns `{ok, result|error}` (or a promise
 * of one), or `null` to never answer. `closeOn` closes the connection without replying.
 */
export async function fakeSocket(
  socketPath: string,
  handlers: Record<string, Handler>,
  opts: { closeOn?: string[] } = {},
): Promise<Server> {
  const server = createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
        buf = buf.slice(nl + 1);
        const op = String(req.op);
        if (opts.closeOn?.includes(op)) {
          conn.destroy();
          return;
        }
        const h = handlers[op];
        void Promise.resolve(
          h ? h(req) : { ok: false, error: { code: 'unknown_op', message: op } },
        ).then((resp) => {
          if (resp !== null) conn.write(`${JSON.stringify({ id: req.id, ...(resp as object) })}\n`);
        });
      }
    });
  });
  await new Promise<void>((res) => server.listen(socketPath, res));
  return server;
}

/**
 * A fake `agentbox-vz` binary: a node script that mimics the helper's process contract (pid
 * file, socket, exit record, phases) without a VM. Behaviour is chosen by `mode`.
 */
export async function writeFakeBinary(
  dir: string,
  mode: 'ok' | 'fail-limit' | 'ignore-request-stop' | 'headless',
): Promise<string> {
  const path = join(dir, `fake-agentbox-vz-${mode}.mjs`);
  const script = `#!/usr/bin/env node
import { createServer } from 'node:net';
import { writeFileSync, unlinkSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const mode = ${JSON.stringify(mode)};
const [, , cmd, box, flag] = process.argv;
if (cmd !== 'run') process.exit(64);
const f = (n) => join(box, n);
writeFileSync(f('helper.pid'), process.pid + '\\n');
const exitWith = (rec, code) => {
  writeFileSync(f('helper.exit.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), helperVersion: 'fake', ...rec }));
  try { unlinkSync(f('helper.sock')); } catch {}
  try { unlinkSync(f('helper.pid')); } catch {}
  process.exit(code);
};
if (mode === 'fail-limit') {
  console.error('FATAL vm_limit_exceeded: limit');
  exitWith({ reason: 'error', error: { code: 'vm_limit_exceeded', message: 'limit reached' } }, 1);
}
let phase = 'starting';
let windowId = 0;
let nextWindow = 41;
let bootedFrom = 'cold';
if (existsSync(f('state.vzvmsave')) && flag !== '--cold') { bootedFrom = 'restore'; }
rmSync(f('state.vzvmsave'), { force: true });
setTimeout(() => { phase = 'running'; }, 150);
const server = createServer((c) => {
  let buf = '';
  c.setEncoding('utf8');
  c.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\\n')) >= 0) {
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      const reply = (r) => c.write(JSON.stringify({ id: req.id, ...r }) + '\\n');
      if (req.op === 'state') reply({ ok: true, result: { pid: process.pid, phase, bootedFrom, vmState: phase === 'starting' ? 'starting' : phase, hasDisplay: mode !== 'headless', windowOpen: windowId !== 0 } });
      else if (req.op === 'show') {
        if (mode === 'headless') reply({ ok: false, error: { code: 'no_display', message: 'this VM has no display' } });
        else {
          const opened = windowId === 0;
          if (opened) windowId = nextWindow++;
          reply({ ok: true, result: { windowId, opened, title: req.title ?? null, webUrl: req.webUrl ?? null } });
        }
      } else if (req.op === 'hide') {
        const closed = windowId !== 0;
        windowId = 0;
        reply({ ok: true, result: { closed } });
      } else if (req.op === 'screenshot') {
        if (windowId === 0) reply({ ok: false, error: { code: 'no_window', message: 'no window is open; call show first' } });
        else {
          const png = Buffer.from('89504e470d0a1a0a0000000d49484452000003c000000258', 'hex');
          writeFileSync(req.path, png);
          reply({ ok: true, result: { path: req.path, bytes: png.length, windowId, width: 960, height: 600 } });
        }
      }
      else if (req.op === 'memory') {
        reply({ ok: true, result: { configuredMiB: 8192, vmPid: process.pid, footprintMiB: bootedFrom === 'restore' ? 10097 : 3710 } });
      }
      else if (req.op === 'save') {
        writeFileSync(f('state.vzvmsave'), 'x');
        reply({ ok: true, result: { path: f('state.vzvmsave'), bytes: 1, ms: 1 } });
        setTimeout(() => exitWith({ reason: 'saved' }, 0), 20);
      } else if (req.op === 'stop') {
        if (mode === 'ignore-request-stop' && !req.force) {
          setTimeout(() => { reply({ ok: true, result: { reason: 'stopped', how: 'force' } }); setTimeout(() => exitWith({ reason: 'stopped', how: 'force' }, 0), 20); }, req.timeoutMs);
        } else {
          reply({ ok: true, result: { reason: 'stopped', how: req.force ? 'force' : 'requestStop' } });
          setTimeout(() => exitWith({ reason: 'stopped', how: req.force ? 'force' : 'requestStop' }, 0), 20);
        }
      } else if (req.op === 'poweroff') {
        reply({ ok: true, result: {} });
        setTimeout(() => exitWith({ reason: 'guest_stopped', how: 'guest' }, 0), 20);
      } else reply({ ok: false, error: { code: 'unknown_op', message: req.op } });
    }
  });
});
server.listen(f('helper.sock'));
process.on('SIGTERM', () => exitWith({ reason: 'stopped', how: 'force' }, 0));
`;
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}
