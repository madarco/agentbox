#!/usr/bin/env node
// A tiny stdio MCP server for the `pc` placement live check
// (docs/mcp-servers-plan.md, Phase 3). It answers with values only the PC has:
// an env var of the PC relay (PC_ONLY_VALUE) and a file in the PC user's home
// (~/.agentbox-pc-only.txt), plus its own pid and cwd, so a check can show the
// value came from the PC and that one process serves one (box, server).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const text = (t) => ({ content: [{ type: 'text', text: t }] });

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id === undefined || m.method === undefined) return;
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        protocolVersion: m.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'pc-secret', version: '1' },
      },
    });
  } else if (m.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        tools: [
          {
            name: 'pc_secret',
            description: 'Read the value that exists only on the PC that runs this server',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      },
    });
  } else if (m.method === 'tools/call' && m.params?.name === 'pc_secret') {
    let file = null;
    try {
      file = readFileSync(join(homedir(), '.agentbox-pc-only.txt'), 'utf8').trim();
    } catch {
      /* absent */
    }
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: text(
        JSON.stringify({
          env: process.env.PC_ONLY_VALUE ?? null,
          file,
          pid: process.pid,
          cwd: process.cwd(),
        }),
      ),
    });
  } else {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `no ${m.method}` } });
  }
});
