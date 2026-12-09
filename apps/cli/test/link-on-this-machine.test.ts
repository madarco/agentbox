import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `agentbox url` / `agentbox screen` on a hetzner/DO box a control box knows.
 *
 * The control box answers `/boxes/:id/web` and `/vnc` with an SSH forward on
 * ITS loopback (measured: `http://127.0.0.1:41055`), so the URL must come from
 * the hub on this machine, while the auto-start stays with the owning hub. And
 * `screen` must not refuse such a box on the local `vncEnabled`, which an older
 * adoption never wrote.
 *
 * Asserted against the source: both actions do real hub round-trips a unit test
 * cannot stand up, and the defect is which hub each half goes to.
 */
const read = (f: string) => readFileSync(join(__dirname, '..', 'src', 'commands', f), 'utf8');

describe.each(['url.ts', 'screen.ts'])('%s', (file) => {
  const src = read(file);
  const branch = src.indexOf('boxLinksResolveOnThisMachine(box)');
  const ownerPath = src.indexOf('!boxUrlsResolveHere(box)');

  it('takes the this-machine path before the owning-hub path', () => {
    expect(branch).toBeGreaterThan(-1);
    expect(ownerPath).toBeGreaterThan(branch);
  });

  it('resolves the URL through resolveLinkOnThisMachine', () => {
    expect(src.slice(branch, ownerPath)).toContain('resolveLinkOnThisMachine(');
  });

  it('is not skipped by --ttl, which a forward ignores', () => {
    const line = src.slice(src.lastIndexOf('if (', branch), branch + 40);
    expect(line).not.toContain('opts.ttl');
  });
});

describe('screen.ts', () => {
  it('checks the local vncEnabled only after the this-machine path', () => {
    const src = read('screen.ts');
    expect(src.indexOf('if (!box.vncEnabled)')).toBeGreaterThan(
      src.indexOf('boxLinksResolveOnThisMachine(box)'),
    );
  });
});

describe('resolveLinkOnThisMachine', () => {
  it('asks the hub on this machine for the URL', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'control-plane', 'with-hub.ts'), 'utf8');
    const fn = src.slice(src.indexOf('export async function resolveLinkOnThisMachine'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    // The owner only: no retry on this machine's hub, which would start the box from here.
    expect(body).not.toContain('withOwningHub');
    expect(body).toContain('withHubClient({ preferLocal: false }');
    expect(body).toContain('withHubClient({ preferLocal: true }, resolve)');
  });
});
