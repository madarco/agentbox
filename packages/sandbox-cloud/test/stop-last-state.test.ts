import { afterEach, describe, expect, it } from 'vitest';
import type {
  BoxRecord,
  CloudBackend,
  CloudExecResult,
  CloudHandle,
  CloudPreviewUrl,
  CloudState,
} from '@agentbox/core';
import { readState, removeBoxRecord } from '@agentbox/sandbox-core';
import { createCloudProvider } from '../src/cloud-provider.js';

// The stop persists through recordBox -> the real ~/.agentbox/state.json
// (STATE_FILE is frozen at module load): a clearly-fake id, scrubbed after.
const TEST_ID = 'test-stop-last-state-xyz';

afterEach(async () => {
  await removeBoxRecord(TEST_ID).catch(() => {});
});

function backend(after: CloudState): CloudBackend {
  return {
    name: 'test-backend',
    provision: async () => ({ sandboxId: 'sb-1' }),
    get: async () => null,
    start: async () => {},
    stop: async () => {},
    pause: async () => {},
    resume: async () => {},
    destroy: async () => {},
    state: async (): Promise<CloudState> => after,
    exec: async (): Promise<CloudExecResult> => ({ exitCode: 0, stdout: '', stderr: '' }),
    uploadFile: async () => {},
    downloadFile: async () => {},
    listFiles: async () => [],
    previewUrl: async (_h: CloudHandle, port: number): Promise<CloudPreviewUrl> => ({
      url: `https://${String(port)}.example`,
    }),
  };
}

const box = {
  id: TEST_ID,
  name: 'test-stop-box',
  provider: 'test-backend',
  workspacePath: '/tmp/does-not-matter',
  cloud: { backend: 'test-backend', sandboxId: 'sb-1', lastState: 'running' },
} as unknown as BoxRecord;

const recorded = async () =>
  (await readState()).boxes.find((b) => b.id === TEST_ID)?.cloud?.lastState;

describe('stop', () => {
  it('records stopped, not paused, when the box really stopped (`ls` reads it)', async () => {
    await createCloudProvider(backend('stopped')).stop(box);
    expect(await recorded()).toBe('stopped');
  });

  it('records paused where the provider reports a stopped box as paused (e2b, hetzner)', async () => {
    await createCloudProvider(backend('paused')).stop(box);
    expect(await recorded()).toBe('paused');
  });

  it('records stopped when the state cannot be read after the stop', async () => {
    const b = backend('stopped');
    b.state = () => Promise.reject(new Error('api down'));
    await createCloudProvider(b).stop(box);
    expect(await recorded()).toBe('stopped');
  });
});
