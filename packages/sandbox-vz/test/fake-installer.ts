import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * A fake `agentbox-vz` for the macOS commands (`install-macos`, `ipsw-latest`): prints the same
 * JSON event lines the helper does, and records its argv in `<dir>/argv.json`.
 */
export async function writeFakeInstaller(
  dir: string,
  mode: 'ok' | 'error-event' | 'crash' | 'slow',
): Promise<string> {
  const path = join(dir, `fake-agentbox-vz-install-${mode}.mjs`);
  const script = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const mode = ${JSON.stringify(mode)};
const dir = ${JSON.stringify(dir)};
writeFileSync(join(dir, 'argv.json'), JSON.stringify(process.argv.slice(2)));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const facts = { build: '26B131', osVersion: '27.2.1', supported: true, minimumCPUs: 2, minimumMemoryMiB: 4096 };
const [, , cmd] = process.argv;
if (cmd === 'ipsw-latest') {
  if (mode === 'error-event') { emit({ event: 'error', code: 'ipsw_fetch_failed', message: 'offline' }); process.exit(1); }
  emit({ event: 'ipsw', url: 'https://updates.example/macos.ipsw', ...facts });
  process.exit(0);
}
if (cmd !== 'install-macos') process.exit(64);
if (mode === 'crash') { console.error('boom: unexpected'); process.exit(2); }
emit({ event: 'image', ...facts });
if (mode === 'error-event') {
  emit({ event: 'error', code: 'ipsw_unsupported', message: 'this Mac cannot install it' });
  process.exit(1);
}
if (mode === 'slow') {
  process.on('SIGTERM', () => { emit({ event: 'error', code: 'cancelled', message: 'install interrupted by signal 15' }); process.exit(1); });
  emit({ event: 'progress', percent: 1 });
  setInterval(() => {}, 1000);
} else {
  console.error('a log line, not an event');
  process.stdout.write('not json either\\n');
  for (const p of [0, 16, 50, 100]) emit({ event: 'progress', percent: p });
  emit({ event: 'done', ms: 1234, diskPath: join(process.argv[4], 'disk.raw'), diskBytes: 1024, diskGiB: 64, ...facts });
  process.exit(0);
}
`;
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}
