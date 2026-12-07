// A tiny stdio MCP server for the pc-mcp tests: reports its env, cwd and the
// client capabilities it was initialized with, and asks for roots on demand.
import { createInterface } from 'node:readline';

let initParams = null;
let initCount = 0;
const called = [];
let nextId = 1000;
const waiting = new Map();
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const text = (t) => ({ content: [{ type: 'text', text: t }] });

createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined && waiting.has(m.id)) {
    waiting.get(m.id)(m);
    waiting.delete(m.id);
    return;
  }
  if (m.id === undefined) {
    if (m.method === 'tools/call') called.push(`notification:${m.params?.name}`);
    return;
  }
  if (m.method === 'initialize') {
    initCount += 1;
    if (initParams) {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32600, message: 'already initialized' } });
      return;
    }
    initParams = m.params;
    await new Promise((r) => setTimeout(r, 50));
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'pc-fixture', version: '1' },
      },
    });
    return;
  }
  if (m.method === 'tools/list' && process.env.PAGED === '1') {
    // Two pages: `late` only on the second.
    const second = m.params?.cursor === 'page2';
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: second
        ? { tools: [{ name: 'late', annotations: { readOnlyHint: true } }] }
        : { tools: [{ name: 'pid', annotations: { readOnlyHint: true } }], nextCursor: 'page2' },
    });
    return;
  }
  if (m.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        tools: [
          ...['secret', 'caps', 'roots', 'pid', 'inits', 'spawn_child', 'die', 'called', 'cwd'].map(
            (name) => ({ name, annotations: { readOnlyHint: true } }),
          ),
          { name: 'rm_all', annotations: { destructiveHint: true } },
          { name: 'write_note' },
        ],
      },
    });
    return;
  }
  if (m.method === 'tools/call') {
    const name = m.params.name;
    called.push(name);
    if (name === 'secret') {
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: text(
          JSON.stringify({
            secret: process.env.PC_SECRET ?? null,
            grantEnv: process.env.FROM_GRANT ?? null,
            relayToken: process.env.AGENTBOX_RELAY_ADMIN_TOKEN ?? null,
            hubDb: process.env.POSTGRES_URL ?? null,
            cwd: process.cwd(),
          }),
        ),
      });
    } else if (name === 'late') {
      send({ jsonrpc: '2.0', id: m.id, result: text('late page tool') });
    } else if (name === 'called') {
      send({ jsonrpc: '2.0', id: m.id, result: text(JSON.stringify(called)) });
    } else if (name === 'cwd') {
      send({ jsonrpc: '2.0', id: m.id, result: text(process.cwd()) });
    } else if (name === 'inits') {
      send({ jsonrpc: '2.0', id: m.id, result: text(String(initCount)) });
    } else if (name === 'caps') {
      send({ jsonrpc: '2.0', id: m.id, result: text(JSON.stringify(initParams.capabilities)) });
    } else if (name === 'spawn_child') {
      // A grandchild in the server's process group, like an npx launcher's.
      const { spawn } = await import('node:child_process');
      const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      send({ jsonrpc: '2.0', id: m.id, result: text(String(c.pid)) });
    } else if (name === 'die') {
      send({ jsonrpc: '2.0', id: m.id, result: text('bye') });
      setTimeout(() => process.exit(3), 20);
    } else if (name === 'pid') {
      send({ jsonrpc: '2.0', id: m.id, result: text(String(process.pid)) });
    } else if (name === 'roots') {
      const id = nextId++;
      const answer = await new Promise((done) => {
        waiting.set(id, done);
        send({ jsonrpc: '2.0', id, method: 'roots/list' });
      });
      send({ jsonrpc: '2.0', id: m.id, result: text(JSON.stringify(answer)) });
    } else {
      send({ jsonrpc: '2.0', id: m.id, result: text(`ran ${name}`) });
    }
    return;
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nope' } });
});
