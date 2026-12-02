import { describe, expect, it, vi } from 'vitest';

const calls: string[][] = [];
vi.mock('execa', () => ({
  execa: (_bin: string, argv: string[]) => {
    calls.push(argv);
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  },
}));

const { execInBox } = await import('../src/docker.js');

describe('execInBox cwd', () => {
  it('runs in the asked dir (`-w`), which per-repo git needs', async () => {
    calls.length = 0;
    await execInBox('agentbox-b1', ['git', 'status'], { user: 'vscode', cwd: '/workspace/web' });
    expect(calls[0]).toEqual([
      'exec',
      '--user',
      'vscode',
      '-w',
      '/workspace/web',
      'agentbox-b1',
      'git',
      'status',
    ]);
  });

  it('adds nothing without a cwd', async () => {
    calls.length = 0;
    await execInBox('agentbox-b1', ['true']);
    expect(calls[0]).toEqual(['exec', 'agentbox-b1', 'true']);
  });
});
