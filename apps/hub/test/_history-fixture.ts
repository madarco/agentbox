// A history service on an in-memory store, a claude-shaped parser and an edge
// that ships frames, for the route tests (golden and tenant scope).
import { createHash } from 'node:crypto';
import {
  registerAgentHistoryModule,
  type AgentHistoryModule,
  type HistoryFrame,
  type HistoryRecord,
} from '@agentbox/core';
import {
  createHistoryService,
  type HistoryArchive,
  type HistoryService,
} from '../app/(history)/lib/history';
import { openSqliteHistoryRepo } from '../lib/history-sqlite';

export function memArchive(): HistoryArchive {
  const m = new Map<string, Buffer>();
  return {
    put: async (k, b) => void m.set(k, Buffer.from(b)),
    get: async (k) => {
      const b = m.get(k);
      if (!b) throw new Error(`missing ${k}`);
      return b;
    },
    delete: async (k) => void m.delete(k),
  };
}

const testModule: AgentHistoryModule = {
  id: 'claude',
  parserVersion: 1,
  identify(_head, path) {
    const sub = /([^/]+)\/subagents\/[^/]+\.jsonl$/.exec(path);
    if (sub) return { sessionId: sub[1]!, child: true };
    return { sessionId: path.slice(path.lastIndexOf('/') + 1).replace(/\.jsonl$/, '') };
  },
  parse(chunk, state) {
    const text =
      (typeof state.partial === 'string' ? state.partial : '') +
      Buffer.from(chunk.bytes).toString('utf8');
    const lines = text.split('\n');
    const partial = lines.pop() ?? '';
    const records: HistoryRecord[] = [];
    let at = chunk.offset;
    for (const raw of lines) {
      const l = JSON.parse(raw) as {
        type?: string;
        timestamp?: string;
        message?: {
          id?: string;
          model?: string;
          content?: unknown;
          usage?: { input_tokens: number; output_tokens: number };
        };
      };
      const ts = l.timestamp ? { ts: l.timestamp } : {};
      const content = l.message?.content;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? 'reply' : '';
      if ((l.type === 'user' || l.type === 'assistant') && text) {
        records.push({ kind: 'turn', role: l.type, text, at, ...ts });
      }
      if (Array.isArray(content)) {
        for (const b of content as Array<{ type?: string; name?: string }>) {
          if (b.type === 'tool_use' && b.name)
            records.push({ kind: 'tool', name: b.name, at, ...ts });
        }
      }
      if (l.message?.usage && l.message.id) {
        records.push({
          kind: 'usage',
          messageId: l.message.id,
          ...(l.message.model ? { model: l.message.model } : {}),
          inputTokens: l.message.usage.input_tokens,
          outputTokens: l.message.usage.output_tokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          at,
          ...ts,
        });
      }
      at += Buffer.byteLength(raw) + 1;
    }
    return { records, state: partial ? { partial } : {} };
  },
};

export function registerTestClaude(): void {
  registerAgentHistoryModule(testModule);
}

export async function historyService(now: () => number) {
  const repo = await openSqliteHistoryRepo(':memory:');
  const svc = createHistoryService({ repo, archive: memArchive(), retentionDays: 90, now });
  return { svc, repo };
}

export const line = (o: object): string => `${JSON.stringify(o)}\n`;

/** One transcript of a few turns, as frames the way the shipper sends them. */
export function transcriptFrames(
  origin: HistoryFrame['origin'],
  sessionId: string,
  day: string,
): HistoryFrame[] {
  const path = `projects/-workspace/${sessionId}.jsonl`;
  const parts = [
    line({ type: 'user', timestamp: `${day}T10:00:00Z`, message: { content: 'say hi please' } }),
    line({
      type: 'assistant',
      timestamp: `${day}T10:00:05Z`,
      message: {
        id: `${sessionId}-m1`,
        model: 'claude-opus-5-5',
        content: [{ type: 'tool_use', name: 'Bash' }],
        usage: { input_tokens: 70, output_tokens: 20 },
      },
    }),
    line({
      type: 'assistant',
      timestamp: `${day}T10:01:00Z`,
      message: {
        id: `${sessionId}-m2`,
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 30, output_tokens: 5 },
      },
    }),
  ];
  const frames: HistoryFrame[] = [];
  let bytes = Buffer.alloc(0);
  for (const p of parts) {
    const data = Buffer.from(p);
    const offset = bytes.length;
    const prefix = offset === 0 ? '' : createHash('sha256').update(bytes).digest('hex');
    bytes = Buffer.concat([bytes, data]);
    frames.push({
      origin,
      agent: 'claude',
      path,
      offset,
      sha256Prefix: prefix,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      data: data.toString('base64'),
    });
  }
  return frames;
}

export type { HistoryService };
