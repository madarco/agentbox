#!/usr/bin/env node
// A tiny stdio MCP server for testing AgentBox's MCP library delivery
// (docs/mcp-servers-plan.md, Phase 1). It needs an API_KEY in its env, the way
// a real API server would, and never prints the key: its `key_check` tool
// answers whether the key is present, its length and a sha256 prefix.
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const key = process.env.API_KEY ?? '';

const tools = [
  {
    name: 'key_check',
    description: 'Report whether this server received its API key (never the key itself)',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add',
    description: 'Add two numbers',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
    annotations: { readOnlyHint: true },
  },
];

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id === undefined) return;
  const ok = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return ok({
        protocolVersion: m.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'agentbox-fake-mcp', version: '1.0.0' },
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools });
    case 'tools/call': {
      const args = m.params?.arguments ?? {};
      if (m.params?.name === 'key_check') {
        const sha = key ? createHash('sha256').update(key).digest('hex').slice(0, 12) : '';
        const text = key
          ? `API_KEY present: ${String(key.length)} characters, sha256 starts ${sha}`
          : 'API_KEY missing';
        return ok({ content: [{ type: 'text', text }] });
      }
      if (m.params?.name === 'add') {
        return ok({ content: [{ type: 'text', text: String(Number(args.a) + Number(args.b)) }] });
      }
      return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
    }
    default:
      return send({
        jsonrpc: '2.0',
        id: m.id,
        error: { code: -32601, message: 'method not found' },
      });
  }
});
