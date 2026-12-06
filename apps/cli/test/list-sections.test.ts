import { describe, expect, it } from 'vitest';
import { sectionHeading, withLocalIndices } from '../src/commands/list.js';

describe('`ls` sections beside a control box', () => {
  it("heads this machine's section with the machine and the control box's with its host", () => {
    expect(
      sectionHeading({ hub: { name: 'remote', url: 'https://cp.example:8443', mode: 'remote' } }),
    ).toBe('Control box cp.example:8443');
    expect(
      sectionHeading({ hub: { name: 'local', url: 'http://127.0.0.1:8787', mode: 'local' } }),
    ).toBe(process.platform === 'darwin' ? 'This Mac' : 'This computer');
  });

  it("numbers each row from its own hub's index", () => {
    const rows = [
      {
        id: 'c1',
        task: 'c1',
        provider: 'e2b',
        status: 'running',
        branch: '',
        projectIndex: 1,
        hub: 'remote',
      },
      {
        id: 'vz1',
        task: 'vz1',
        provider: 'vz',
        status: 'running',
        branch: '',
        projectIndex: 3,
        hub: 'local',
      },
    ];
    const out = withLocalIndices(rows, new Map(), (b) => b.hub === 'local');
    expect(out.map((b) => b.projectIndex)).toEqual([undefined, 3]);
  });
});
