import { describe, expect, it } from 'vitest';
import { askMcpApproval } from '../src/mcp-rpc.js';
import { PendingPrompts, PromptSubscribers, type PromptMirror } from '../src/prompts.js';

/**
 * MCP asks of one box run side by side, so each carries its own mirror; the
 * box's single mirror slot stays with its `cp` / git confirms (review of #695).
 */
describe('per-prompt mirrors', () => {
  it('two concurrent MCP asks each reach their own mirror and settle on their own', async () => {
    const prompts = new PendingPrompts();
    const subscribers = new PromptSubscribers();
    const seen: Record<string, string[]> = { a: [], b: [], box: [] };
    const answers: Record<string, (a: 'y' | 'n') => void> = {};
    const mirror =
      (key: string): PromptMirror =>
      (ev, answer) => {
        seen[key]!.push(ev.context?.command ?? '');
        answers[key] = (a) => answer(a);
      };
    const unBox = prompts.mirror('box-1', mirror('box'));
    const a = askMcpApproval(
      prompts,
      subscribers,
      'box-1',
      { message: 'A', command: 'mcp s.a' },
      {
        mirror: mirror('a'),
      },
    );
    const b = askMcpApproval(
      prompts,
      subscribers,
      'box-1',
      { message: 'B', command: 'mcp s.b' },
      {
        mirror: mirror('b'),
      },
    );
    expect(seen).toEqual({ a: ['mcp s.a'], b: ['mcp s.b'], box: [] });
    // B settles first; A is still waiting for its own answer.
    answers.b!('n');
    expect(await b).toBe(false);
    let aDone = false;
    void a.then(() => (aDone = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(aDone).toBe(false);
    answers.a!('y');
    expect(await a).toBe(true);
    // A confirm with no mirror of its own still goes through the box's slot.
    void prompts.add('box-1', {
      id: 'cp-1',
      kind: 'confirm',
      message: 'copy?',
      context: { command: 'cp.fromHost' },
    });
    expect(seen.box).toEqual(['cp.fromHost']);
    unBox();
  });
});
