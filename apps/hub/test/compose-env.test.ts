import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The VPS hub runs in this compose service and sees only the variables its
// `environment:` block names. An auth setting the docs tell an operator to put
// in control-plane.env (the compose env-file) is dead unless it is passed here.
// The package overlay (docker-compose.package.yml) inherits this block.

const compose = readFileSync(join(import.meta.dirname, '..', 'docker-compose.yml'), 'utf8');

describe('docker-compose.yml passes the auth settings through', () => {
  for (const name of [
    'BETTER_AUTH_SECRET',
    'BETTER_AUTH_URL',
    'AGENTBOX_HUB_ADMIN_EMAIL',
    'AGENTBOX_HUB_ADMIN_PASSWORD',
  ]) {
    it(name, () => {
      expect(compose).toContain(`${name}: \${${name}:-}`);
    });
  }

  it('does not redefine environment in the package overlay', () => {
    const overlay = readFileSync(
      join(import.meta.dirname, '..', 'docker-compose.package.yml'),
      'utf8',
    );
    expect(overlay).not.toMatch(/^\s+environment:/m);
  });
});
