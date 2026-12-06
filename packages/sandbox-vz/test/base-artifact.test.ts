/**
 * Published vz bases (plan Phase 9): the tag a fingerprint names, packing a disk into chunks and
 * reassembling it (sparse, checksummed, resumable) through an in-memory registry, and the order
 * `prepare` and a create follow: pull first, bake on a miss, never pull with `--build` or an empty
 * `box.imageRegistry`.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOX_IMAGE_REGISTRY } from '@agentbox/sandbox-core';
import {
  PUBLISHED_VZ_BASES,
  RegistryClient,
  fetchBlobResumable,
  isPublishedVzBase,
  makeVzBackend,
  packVzBase,
  parseBearerChallenge,
  parseRef,
  prepareVz,
  pullPublishedVzBase,
  pullVzBase,
  pushOciLayout,
  readPreparedState,
  registryBaseUrl,
  ubuntuFlavor,
  validateArtifact,
  vzBaseBuildContext,
  vzBaseRefFor,
  vzPullRegistry,
  writePreparedState,
  type OciManifest,
  type VzBaseArtifactConfig,
} from '../src/index.js';
import { fakeRegistry } from './fake-registry.js';
import { fakeWorld, type FakeWorld } from './fake-deps.js';

const CHUNK = 64 * 1024;
const FP = 'ab'.repeat(32);
const REG = 'localhost:5005/agentbox/box';

let dir: string;
let world: FakeWorld | null = null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vzart-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  if (world) await rm(world.home, { recursive: true, force: true });
  world = null;
});

/**
 * A disk of 4 chunks and a short tail: data with zero blocks inside, an all-zero chunk, a copy of
 * the first chunk (one shared layer), more data, and a partial last chunk.
 */
async function makeDisk(path: string): Promise<Buffer> {
  const data = Buffer.alloc(4 * CHUNK + 5000);
  for (let i = 0; i < CHUNK; i++) data[i] = (i * 7 + 3) & 0xff;
  data.fill(0, 8192, 16384);
  data.copy(data, 2 * CHUNK, 0, CHUNK);
  for (let i = 3 * CHUNK; i < 3 * CHUNK + 4096; i++) data[i] = i & 0xff;
  for (let i = 4 * CHUNK; i < data.length; i++) data[i] = 0x5a;
  await writeFile(path, data);
  return data;
}

async function packAndPush(
  reg: ReturnType<typeof fakeRegistry>,
  meta: { provider?: string; contextSha256?: string } = {},
  ref = `${REG}:vz-${FP.slice(0, 16)}`,
) {
  const disk = join(dir, 'src.raw');
  const data = await makeDisk(disk);
  const packed = await packVzBase({
    disk,
    outDir: join(dir, 'oci'),
    meta: { provider: meta.provider ?? 'vz', contextSha256: meta.contextSha256 ?? FP },
    chunkBytes: CHUNK,
    level: 3,
  });
  await pushOciLayout({ dir: join(dir, 'oci'), ref, fetchImpl: reg.fetch });
  return { data, packed };
}

describe('vzBaseRefFor', () => {
  it('tags the box image repo with the provider and the first 16 hex of the fingerprint', () => {
    expect(vzBaseRefFor('vz', FP)).toBe(`${BOX_IMAGE_REGISTRY}:vz-abababababababab`);
    expect(vzBaseRefFor('vz', FP, 'my.registry/mirror/box')).toBe(
      'my.registry/mirror/box:vz-abababababababab',
    );
  });

  it('refuses the guest kinds that are never published', () => {
    expect(PUBLISHED_VZ_BASES).toEqual(['vz']);
    expect(isPublishedVzBase('vz-macos')).toBe(false);
    expect(() => vzBaseRefFor('vz-macos', FP)).toThrow(/never published/);
    expect(() => vzBaseRefFor('vz-omarchy', FP)).toThrow(/never published/);
    expect(() => vzBaseRefFor('vz', 'not-hex')).toThrow(/fingerprint/);
  });

  it('pulls only when allowed and the registry is set', () => {
    expect(vzPullRegistry({})).toBe(BOX_IMAGE_REGISTRY);
    expect(vzPullRegistry({ registry: '' })).toBeNull();
    expect(vzPullRegistry({ registry: '  ' })).toBeNull();
    expect(vzPullRegistry({ allowPull: false, registry: REG })).toBeNull();
    expect(vzPullRegistry({ registry: REG })).toBe(REG);
  });
});

describe('registry refs and auth', () => {
  it('parses host, repository and tag', () => {
    expect(parseRef('ghcr.io/madarco/agentbox/box:vz-0123')).toEqual({
      host: 'ghcr.io',
      name: 'madarco/agentbox/box',
      tag: 'vz-0123',
    });
    expect(parseRef('localhost:5005/a/b:t').host).toBe('localhost:5005');
    expect(() => parseRef('madarco/box:t')).toThrow(/no registry host/);
    expect(() => parseRef('ghcr.io/x/y')).toThrow(/no tag/);
    expect(() => parseRef('ghcr.io/x/y@sha256:00')).toThrow(/digest/);
  });

  it('speaks plain HTTP only to this machine', () => {
    expect(registryBaseUrl('localhost:5005')).toBe('http://localhost:5005');
    expect(registryBaseUrl('127.0.0.1:5000')).toBe('http://127.0.0.1:5000');
    expect(registryBaseUrl('ghcr.io')).toBe('https://ghcr.io');
    expect(registryBaseUrl('registry.local:5000')).toBe('https://registry.local:5000');
  });

  it('reads a bearer challenge', () => {
    expect(
      parseBearerChallenge(
        'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:a/b:pull"',
      ),
    ).toEqual({ realm: 'https://ghcr.io/token', service: 'ghcr.io', scope: 'repository:a/b:pull' });
    expect(parseBearerChallenge('Basic realm="x"')).toBeNull();
  });

  it('answers a 401 with an anonymous token and retries', async () => {
    const reg = fakeRegistry({ requireToken: true });
    reg.manifests.set('t', '{}');
    const { client, tag } = RegistryClient.forRef(`${REG}:t`, { fetchImpl: reg.fetch });
    expect(await client.manifestExists(tag)).toBe(true);
    expect(reg.requests).toEqual([
      'HEAD /v2/agentbox/box/manifests/t',
      'GET /token',
      'HEAD /v2/agentbox/box/manifests/t',
    ]);
  });
});

describe('packVzBase and pullVzBase', () => {
  it('round-trips a disk: zero chunks left out, shared chunks stored once, written back sparse', async () => {
    const reg = fakeRegistry({ requireToken: true });
    const { data, packed } = await packAndPush(reg);
    // Chunk 1 is all zero; chunks 0 and 2 are one layer.
    expect(packed.chunks).toBe(4);
    expect(new Set(packed.manifest.layers.map((l) => l.digest)).size).toBe(3);
    expect(reg.blobs.size).toBe(4); // three chunk layers and the config

    const disk = join(dir, 'out', 'disk.raw');
    await mkdir(dirname(disk), { recursive: true });
    const r = await pullVzBase({
      ref: `${REG}:vz-${FP.slice(0, 16)}`,
      provider: 'vz',
      contextSha256: FP,
      stagingDir: join(dir, 'staging'),
      disk,
      fetchImpl: reg.fetch,
    });
    expect(r.status).toBe('pulled');
    const got = await readFile(disk);
    expect(got.equals(data)).toBe(true);
    if (r.status !== 'pulled') return;
    // Only the non-zero 4 KiB blocks were written: 14 in each copy of the first chunk, one in
    // the fourth, and the tail.
    expect(r.writtenBytes).toBe((14 + 14 + 1) * 4096 + 5000);
    expect(existsSync(join(dir, 'staging'))).toBe(false);
    expect(existsSync(`${disk}.part`)).toBe(false);
  });

  it('says missing for an unpublished tag or a registry that refuses anonymous reads', async () => {
    const opts = {
      ref: `${REG}:vz-${FP.slice(0, 16)}`,
      provider: 'vz',
      contextSha256: FP,
      stagingDir: join(dir, 'staging'),
      disk: join(dir, 'disk.raw'),
    };
    const empty = await pullVzBase({ ...opts, fetchImpl: fakeRegistry().fetch });
    expect(empty).toEqual({ status: 'missing', reason: expect.stringMatching(/not published/) });
    const denied = await pullVzBase({ ...opts, fetchImpl: fakeRegistry({ deny: 403 }).fetch });
    expect(denied).toEqual({ status: 'missing', reason: expect.stringMatching(/HTTP 403/) });
  });

  it('refuses an artifact built from another fingerprint or for another provider', async () => {
    const reg = fakeRegistry();
    await packAndPush(reg, { contextSha256: 'cd'.repeat(32) });
    await expect(
      pullVzBase({
        ref: `${REG}:vz-${FP.slice(0, 16)}`,
        provider: 'vz',
        contextSha256: FP,
        stagingDir: join(dir, 'staging'),
        disk: join(dir, 'disk.raw'),
        fetchImpl: reg.fetch,
      }),
    ).rejects.toThrow(/built from cdcdcdcdcdcdcdcd/);
    expect(existsSync(join(dir, 'disk.raw'))).toBe(false);
  });

  it('validates the chunk map against the manifest', () => {
    const DIGEST_A = `sha256:${'a'.repeat(64)}`;
    const manifest: OciManifest = {
      schemaVersion: 2,
      config: {
        mediaType: 'application/vnd.agentbox.vz-base.config.v1+json',
        digest: 'sha256:c',
        size: 1,
      },
      layers: [
        {
          mediaType: 'application/vnd.agentbox.vz-disk.chunk.v1+zstd',
          digest: DIGEST_A,
          size: 10,
        },
      ],
    };
    const config: VzBaseArtifactConfig = {
      schema: 1,
      provider: 'vz',
      contextSha256: FP,
      diskBytes: 2 * CHUNK,
      chunkBytes: CHUNK,
      createdAt: '',
      chunks: [{ offset: 0, length: CHUNK, rawSha256: 'e'.repeat(64), digest: DIGEST_A, size: 10 }],
    };
    expect(() =>
      validateArtifact(manifest, config, { provider: 'vz', contextSha256: FP }),
    ).not.toThrow();
    expect(() =>
      validateArtifact(
        manifest,
        { ...config, provider: 'vz-omarchy' },
        { provider: 'vz', contextSha256: FP },
      ),
    ).toThrow(/holds a vz-omarchy base/);
    const outside = { ...config, chunks: [{ ...config.chunks[0]!, offset: 2 * CHUNK }] };
    expect(() =>
      validateArtifact(manifest, outside, { provider: 'vz', contextSha256: FP }),
    ).toThrow(/out of place/);
    const unknown = {
      ...config,
      chunks: [{ ...config.chunks[0]!, digest: `sha256:${'b'.repeat(64)}` }],
    };
    expect(() =>
      validateArtifact(manifest, unknown, { provider: 'vz', contextSha256: FP }),
    ).toThrow(/names no layer/);
    // The digest becomes a file name in the staging dir.
    const traversal = { ...config, chunks: [{ ...config.chunks[0]!, digest: 'sha256:../../x' }] };
    expect(() =>
      validateArtifact(manifest, traversal, { provider: 'vz', contextSha256: FP }),
    ).toThrow(/malformed digest/);
  });
});

describe('fetchBlobResumable', () => {
  const blob = Buffer.from(Array.from({ length: 50_000 }, (_, i) => (i * 13) & 0xff));
  const digest = `sha256:${createHash('sha256').update(blob).digest('hex')}`;

  it('continues a dropped download with a Range request instead of starting over', async () => {
    const reg = fakeRegistry();
    reg.blobs.set(digest, blob);
    reg.dropAfter.set(digest, 20_000);
    const { client } = RegistryClient.forRef(`${REG}:t`, { fetchImpl: reg.fetch });
    await fetchBlobResumable(client, digest, blob.length, dir);
    expect((await readFile(join(dir, digest.slice(7)))).equals(blob)).toBe(true);
    expect(reg.blobBytesServed).toBe(blob.length);
  });

  it('resumes a .part left by an earlier run, and keeps a finished blob', async () => {
    const reg = fakeRegistry();
    reg.blobs.set(digest, blob);
    await writeFile(join(dir, `${digest.slice(7)}.part`), blob.subarray(0, 30_000));
    const { client } = RegistryClient.forRef(`${REG}:t`, { fetchImpl: reg.fetch });
    expect(await fetchBlobResumable(client, digest, blob.length, dir)).toBe(20_000);
    expect(await fetchBlobResumable(client, digest, blob.length, dir)).toBe(0);
    expect(reg.blobBytesServed).toBe(20_000);
  });

  it('throws away a download that fails its checksum and fetches it again', async () => {
    const reg = fakeRegistry();
    reg.blobs.set(digest, blob);
    reg.corruptOnce.add(digest);
    const { client } = RegistryClient.forRef(`${REG}:t`, { fetchImpl: reg.fetch });
    await fetchBlobResumable(client, digest, blob.length, dir);
    expect((await readFile(join(dir, digest.slice(7)))).equals(blob)).toBe(true);
    expect(reg.blobBytesServed).toBe(2 * blob.length);
  });

  it('gives up after its attempts on a blob that is always corrupt', async () => {
    const reg = fakeRegistry();
    reg.blobs.set(digest, Buffer.from('not the blob'));
    const { client } = RegistryClient.forRef(`${REG}:t`, { fetchImpl: reg.fetch });
    await expect(fetchBlobResumable(client, digest, 12, dir, 2)).rejects.toThrow(/checksum/);
    expect(await readdir(dir)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// prepare and create

/** Every runtime asset at its monorepo path, so the fingerprint is computed from this tree. */
const ASSET_PATHS = [
  'packages/sandbox-hetzner/scripts/install-box.sh',
  'packages/ctl/dist/bin.cjs',
  'packages/sandbox-docker/scripts/agentbox-vnc-start',
  'packages/sandbox-docker/scripts/agentbox-dockerd-start',
  'packages/sandbox-docker/scripts/agentbox-portless-trust',
  'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
  'packages/sandbox-docker/scripts/agentbox-open',
  'packages/sandbox-docker/scripts/chromium-resolver',
  'packages/sandbox-docker/scripts/gh-shim',
  'packages/sandbox-docker/scripts/git-shim',
  'packages/sandbox-docker/scripts/agentbox-tool-shim',
  'packages/sandbox-hetzner/scripts/custom-system-CLAUDE.md',
  'packages/sandbox-docker/scripts/claude-managed-settings.json',
  'packages/sandbox-docker/scripts/agentbox-codex-hooks.json',
  'apps/cli/share/agentbox-setup/SKILL.md',
  'apps/cli/share/agentbox-identity/SKILL.md',
];

async function fakeRepo(root: string): Promise<void> {
  for (const rel of ASSET_PATHS) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), `# ${rel}\n`);
  }
}

function asDarwinArm64(): () => void {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
  return () => {
    Object.defineProperty(process, 'platform', platform);
    Object.defineProperty(process, 'arch', arch);
  };
}

describe('prepareVz: pull before bake', () => {
  let restore: () => void = () => {};
  afterEach(() => restore());

  async function setupPrepare() {
    world = await fakeWorld({ withBase: false });
    const repoRoot = join(dir, 'repo');
    await fakeRepo(repoRoot);
    const { fingerprint } = await vzBaseBuildContext('vz', { repoRoot });
    restore = asDarwinArm64();
    const logs: string[] = [];
    return { w: world, repoRoot, fingerprint, logs, onLog: (l: string) => logs.push(l) };
  }

  it('pulls the base the current fingerprint names and records it, baking nothing', async () => {
    const { w, repoRoot, fingerprint, onLog, logs } = await setupPrepare();
    const reg = fakeRegistry();
    const { data } = await packAndPush(
      reg,
      { contextSha256: fingerprint },
      vzBaseRefFor('vz', fingerprint, REG),
    );
    const r = await prepareVz({
      deps: w.deps,
      repoRoot,
      registry: REG,
      fetchImpl: reg.fetch,
      onLog,
    });
    expect(r).toMatchObject({ baked: false, pulledFrom: vzBaseRefFor('vz', fingerprint, REG) });
    expect(r.snapshotName).toBe(`agentbox-base-vz-${fingerprint.slice(0, 12)}`);
    const base = readPreparedState(w.home).base!;
    expect(base.contextSha256).toBe(fingerprint);
    expect(base.pulledFrom).toBe(vzBaseRefFor('vz', fingerprint, REG));
    expect((await readFile(join(base.dir, 'disk.raw'))).equals(data)).toBe(true);
    expect(logs.join('\n')).not.toMatch(/Ubuntu/);
    expect(w.vms.size).toBe(0);
  });

  it('bakes locally when the registry has no artifact for this fingerprint', async () => {
    const { w, repoRoot, onLog, logs } = await setupPrepare();
    const reg = fakeRegistry();
    // The bake's first step, the Ubuntu download, is pointed at nothing so the test stops there.
    await expect(
      prepareVz({
        deps: w.deps,
        repoRoot,
        registry: REG,
        fetchImpl: reg.fetch,
        imageBaseUrl: 'http://127.0.0.1:9/',
        onLog,
      }),
    ).rejects.toThrow(/SHA256SUMS/);
    expect(logs.some((l) => /no published base: .* is not published/.test(l))).toBe(true);
    expect(logs.some((l) => /fetching the Ubuntu/.test(l))).toBe(true);
  });

  it('bakes locally when the pull fails part way', async () => {
    const { w, repoRoot, fingerprint, onLog, logs } = await setupPrepare();
    const reg = fakeRegistry();
    const { packed } = await packAndPush(
      reg,
      { contextSha256: fingerprint },
      vzBaseRefFor('vz', fingerprint, REG),
    );
    reg.blobs.delete(packed.manifest.layers[0]!.digest);
    await expect(
      prepareVz({
        deps: w.deps,
        repoRoot,
        registry: REG,
        fetchImpl: reg.fetch,
        imageBaseUrl: 'http://127.0.0.1:9/',
        onLog,
      }),
    ).rejects.toThrow(/SHA256SUMS/);
    expect(
      logs.some((l) => /pulling the published base failed .*; baking locally instead/.test(l)),
    ).toBe(true);
    expect(readPreparedState(w.home).base).toBeUndefined();
  });

  it('never asks the registry with box.imageRegistry="" or --build', async () => {
    const { w, repoRoot, onLog, logs } = await setupPrepare();
    const reg = fakeRegistry();
    for (const opts of [{ registry: '' }, { allowPull: false, registry: REG }]) {
      await expect(
        prepareVz({
          deps: w.deps,
          repoRoot,
          ...opts,
          fetchImpl: reg.fetch,
          imageBaseUrl: 'http://127.0.0.1:9/',
          onLog,
        }),
      ).rejects.toThrow(/SHA256SUMS/);
    }
    expect(reg.requests).toEqual([]);
    expect(logs.filter((l) => /baking locally/.test(l))).toHaveLength(2);
  });
});

describe('pullPublishedVzBase', () => {
  it('reuses a base another job pulled while it waited, without downloading', async () => {
    world = await fakeWorld({ withBase: false });
    const reg = fakeRegistry();
    const base = {
      description: 'agentbox-base-vz-x',
      dir: join(world.home, 'b'),
      contextSha256: FP,
      createdAt: '',
    };
    const got = await pullPublishedVzBase({
      provider: 'vz',
      fingerprint: FP,
      registry: REG,
      home: world.home,
      record: () => {
        throw new Error('nothing to record');
      },
      current: () => base,
      fetchImpl: reg.fetch,
    });
    expect(got).toBe(base);
    expect(reg.requests).toEqual([]);
  });
});

describe('a create that finds no base', () => {
  async function backendWith(fetchBase: typeof ubuntuFlavor.fetchBase) {
    world = await fakeWorld({ withBase: false });
    const calls: string[] = [];
    const w = world;
    const backend = makeVzBackend({
      deps: w.deps,
      hostMemoryBytes: () => 64 * 1024 ** 3,
      notify: () => {},
      flavor: {
        ...ubuntuFlavor,
        fetchBase: async (req) => {
          calls.push(req.registry);
          return fetchBase ? fetchBase(req) : null;
        },
      },
    });
    return { w, backend, calls };
  }

  it('pulls the published base and boots from it', async () => {
    const { w, backend, calls } = await backendWith(async ({ home }) => {
      const baseDir = join(home, '.agentbox', 'vz', 'bases', 'vz', 'f00d');
      await mkdir(baseDir, { recursive: true });
      const fh = await open(join(baseDir, 'disk.raw'), 'w');
      await fh.write('pulled-base');
      await fh.close();
      const base = {
        description: 'agentbox-base-vz-f00d',
        dir: baseDir,
        contextSha256: FP,
        createdAt: '',
      };
      writePreparedState({ schema: 1, base }, home);
      return base;
    });
    const h = await backend.provision({ name: 'b', image: '', imageRegistry: REG });
    expect(calls).toEqual([REG]);
    expect(existsSync(join(w.home, '.agentbox', 'vz', 'boxes', h.sandboxId, 'disk.raw'))).toBe(
      true,
    );
    expect(
      (await stat(join(w.home, '.agentbox', 'vz', 'boxes', h.sandboxId, 'disk.raw'))).size,
    ).toBeGreaterThan(0);
  });

  it('asks for prepare when nothing is published', async () => {
    const { backend, calls } = await backendWith(undefined);
    await expect(backend.provision({ name: 'b', image: '', imageRegistry: REG })).rejects.toThrow(
      /agentbox prepare --provider vz/,
    );
    expect(calls).toEqual([REG]);
  });

  it('does not pull with box.imageRegistry="" or --build', async () => {
    const { backend, calls } = await backendWith(undefined);
    await expect(backend.provision({ name: 'b', image: '', imageRegistry: '' })).rejects.toThrow(
      /agentbox prepare/,
    );
    await expect(
      backend.provision({ name: 'b', image: '', imageRegistry: REG, allowPull: false }),
    ).rejects.toThrow(/agentbox prepare/);
    expect(calls).toEqual([]);
  });
});
