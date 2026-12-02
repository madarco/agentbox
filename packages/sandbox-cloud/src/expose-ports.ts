/**
 * Extract the internal `expose.port` values from a workspace's
 * `agentbox.yaml`. The cloud provider mints a preview URL per port so
 * users can hit services directly (the WebProxy on port 8080 also
 * stays — this is a side channel for raw access).
 *
 * Intentionally minimal: we don't validate the rest of the schema. The
 * supervisor enforces correctness at run-time; here we just need the
 * numeric `services.*.expose.port` values. Errors (missing file, bad
 * YAML, unexpected shape) silently degrade to "no extra ports", which
 * matches the existing "URL is best-effort at create" semantics.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

export async function readExposedServicePorts(workspacePath: string): Promise<number[]> {
  const top = await readYamlDoc(join(workspacePath, 'agentbox.yaml'));
  if (!isPlainObject(top)) return [];
  const docs: unknown[] = [top];
  // `include:` pulls in other files (the repos' own agentbox.yaml); their
  // services land in the same box. Paths are validated strictly by the
  // supervisor; here an odd entry is just skipped. An included file that is
  // not on this machine (a repo only the box clones, multi-repo Phase 5)
  // contributes no port: that box's web port then needs its expose: in the
  // top file.
  const include = top['include'];
  if (Array.isArray(include)) {
    for (const raw of include) {
      const rel = typeof raw === 'string' ? raw.trim() : '';
      if (!rel || rel.startsWith('/') || rel.split(/[\\/]/).includes('..')) continue;
      docs.push(await readYamlDoc(join(workspacePath, rel)));
    }
  }
  const out = new Set<number>();
  for (const doc of docs) {
    if (!isPlainObject(doc)) continue;
    const services = doc['services'];
    if (!isPlainObject(services)) continue;
    for (const value of Object.values(services)) {
      if (!isPlainObject(value)) continue;
      const expose = value['expose'];
      if (!isPlainObject(expose)) continue;
      const port = expose['port'];
      if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65_536) {
        out.add(port);
      }
    }
  }
  return [...out].sort((a, b) => a - b);
}

async function readYamlDoc(path: string): Promise<unknown> {
  try {
    return parseYaml(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
