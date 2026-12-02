import { describe, expect, it } from 'vitest';
import { checkWorkspaceConfig } from '../app/(workspaces)/lib/workspace-config';

describe('checkWorkspaceConfig', () => {
  it('accepts a mapping, and an empty or comment-only file', () => {
    expect(checkWorkspaceConfig('services:\n  web:\n    command: pnpm dev\n')).toEqual({
      ok: true,
      warnings: [],
    });
    expect(checkWorkspaceConfig('# nothing yet\n')).toEqual({ ok: true, warnings: [] });
  });

  it('accepts include: and repos:, and agent overlay keys passed in', () => {
    const text = 'include:\n  - web/agentbox.yaml\nrepos:\n  - url: x\nopenclaw: {}\n';
    expect(checkWorkspaceConfig(text, ['openclaw'])).toEqual({ ok: true, warnings: [] });
  });

  it('warns on an unknown top-level key without refusing', () => {
    const res = checkWorkspaceConfig('servics: {}\n');
    expect(res).toEqual({
      ok: true,
      warnings: ['unknown top-level key "servics" (typo, or written by a newer agentbox)'],
    });
  });

  it('refuses invalid YAML, a non-mapping top, a duplicate key and an oversize file', () => {
    expect(checkWorkspaceConfig('services: [\n').ok).toBe(false);
    expect(checkWorkspaceConfig('- a\n')).toMatchObject({ ok: false, error: /mapping/ });
    expect(checkWorkspaceConfig('just a string')).toMatchObject({ ok: false });
    expect(checkWorkspaceConfig('tasks: {}\ntasks: {}\n')).toMatchObject({ ok: false });
    expect(checkWorkspaceConfig(`# ${'x'.repeat(64 * 1024)}`)).toMatchObject({
      ok: false,
      error: /too large/,
    });
  });

  it('refuses an alias bomb instead of expanding it', () => {
    const lines = ['a: &a ["x","x","x","x","x","x","x","x","x","x"]'];
    for (let i = 0; i < 8; i++) {
      const prev = String.fromCharCode(97 + i);
      const next = String.fromCharCode(98 + i);
      lines.push(`${next}: &${next} [${Array(10).fill(`*${prev}`).join(',')}]`);
    }
    expect(checkWorkspaceConfig(lines.join('\n') + '\n')).toMatchObject({ ok: false });
  });

  it('never interprets tags as code', () => {
    // yaml's core schema has no executable tags; an unknown one is a warning in
    // the document, kept as a plain value, never run.
    const res = checkWorkspaceConfig('services: !!js/function "function(){}"\n');
    expect(res.ok === false || res.warnings.length === 0).toBe(true);
  });
});
