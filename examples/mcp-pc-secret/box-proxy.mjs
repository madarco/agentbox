#!/usr/bin/env node
// Test harness, run INSIDE a docker box: a stdio MCP server that forwards each
// message to the box's relay as `mcp.message {server, message}`, the route a
// library server in hub or pc placement takes. It stands in for Phase 1's
// aggregating `agentbox-ctl mcp servers` entry until that lands, so an agent
// can be pointed at one library server by hand:
//
//   claude mcp add pcsecret -- node /tmp/box-proxy.mjs pcsecret
//
// It reads the box's relay URL and token the way agentbox-ctl does
// (AGENTBOX_RELAY_URL / _TOKEN, else /run/agentbox/relay.env). Docker /rpc
// only: a cloud box's parked RPC (a 202) is not polled here.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const server = process.argv[2];
if (!server) {
  process.stderr.write('usage: box-proxy.mjs <server>\n');
  process.exit(64);
}

function relayEnv() {
  let url = process.env.AGENTBOX_RELAY_URL;
  let token = process.env.AGENTBOX_RELAY_TOKEN;
  if (url && token) return { url, token };
  const file = process.env.AGENTBOX_RELAY_ENV_FILE ?? '/run/agentbox/relay.env';
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k === 'AGENTBOX_RELAY_URL') url ??= v;
    if (k === 'AGENTBOX_RELAY_TOKEN') token ??= v;
  }
  return { url, token };
}

const { url, token } = relayEnv();
const endpoint = `${String(url).replace(/\/+$/, '')}/rpc`;

async function forward(message) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ method: 'mcp.message', params: { server, message } }),
    signal: AbortSignal.timeout(15 * 60_000),
  });
  const body = await res.json();
  if (body.exitCode !== 0) throw new Error(body.stderr || `relay exit ${body.exitCode}`);
  return JSON.parse(body.stdout).message ?? null;
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  forward(msg)
    .then((reply) => {
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`box-proxy: ${err.message}\n`);
      if (msg.id !== undefined) {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } })}\n`,
        );
      }
    });
});
