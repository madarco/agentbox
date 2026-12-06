#!/usr/bin/env node
/**
 * CI side of the published vz bases (docs/plans/apple-vz-provider-plan.md, Phase 9). Run after
 * `pnpm build`; it imports @agentbox/sandbox-vz's dist.
 *
 *   vz-base.mjs fingerprint <provider>          print the base fingerprint (the tag's identity)
 *   vz-base.mjs ref <provider> [registry]       print the artifact ref for the current fingerprint
 *   vz-base.mjs stage <provider> <dir>          copy the runtime assets under their /tmp names
 *   vz-base.mjs pack <provider> <disk> <outdir> [--image-sha <sha>] [--level <zstd level>]
 *                                               compress the disk into an OCI layout dir
 *   vz-base.mjs push <outdir> <ref>             push that dir (auth: VZ_REGISTRY_USER/_PASSWORD)
 *   vz-base.mjs exists <ref>                    exit 0 when the ref is published, 1 when not
 *
 * Only `vz` today: `vz-omarchy` is baked on the Mac (the plan says why), and `vz-macos` is never
 * published (Apple's licence).
 */
import { copyFile, chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const vz = await import(resolve(here, '..', '..', 'dist', 'index.js'));

const [cmd, ...args] = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function provider(name) {
  if (!vz.PUBLISHED_VZ_BASES.includes(name)) {
    throw new Error(
      `'${name}' bases are not published (published: ${vz.PUBLISHED_VZ_BASES.join(', ')})`,
    );
  }
  return name;
}

function auth() {
  const user = process.env.VZ_REGISTRY_USER;
  const password = process.env.VZ_REGISTRY_PASSWORD;
  return user && password ? { user, password } : undefined;
}

switch (cmd) {
  case 'fingerprint': {
    const { fingerprint } = await vz.vzBaseBuildContext(provider(args[0]));
    console.log(fingerprint);
    break;
  }
  case 'ref': {
    const { fingerprint } = await vz.vzBaseBuildContext(provider(args[0]));
    console.log(vz.vzBaseRefFor(args[0], fingerprint, args[1]));
    break;
  }
  case 'stage': {
    const ctx = await vz.vzBaseBuildContext(provider(args[0]));
    const dir = args[1];
    await mkdir(dir, { recursive: true });
    for (const a of ctx.assets) {
      const dst = join(dir, a.remoteBasename);
      await copyFile(a.localPath, dst);
      await chmod(dst, a.remoteMode ?? 0o644);
    }
    console.log(ctx.fingerprint);
    break;
  }
  case 'pack': {
    const [name, disk, outDir] = args;
    const ctx = await vz.vzBaseBuildContext(provider(name));
    const started = Date.now();
    const res = await vz.packVzBase({
      disk,
      outDir,
      meta: {
        provider: name,
        contextSha256: ctx.fingerprint,
        files: ctx.files,
        ...(flag('--image-sha') ? { imageSha256: flag('--image-sha') } : {}),
      },
      ...(flag('--level') ? { level: Number(flag('--level')) } : {}),
      onLog: (l) => console.log(l),
    });
    console.log(
      `packed ${String(res.chunks)} chunks, ${String(Math.round(res.compressedBytes / 1048576))} MiB compressed, in ${String(Math.round((Date.now() - started) / 1000))} s`,
    );
    break;
  }
  case 'push': {
    const [outDir, ref] = args;
    await vz.pushOciLayout({ dir: outDir, ref, auth: auth(), onLog: (l) => console.log(l) });
    break;
  }
  case 'exists': {
    const found = await vz.manifestExists({ ref: args[0], auth: auth() });
    console.log(found ? 'published' : 'not published');
    process.exit(found ? 0 : 1);
    break;
  }
  default:
    console.error('usage: vz-base.mjs fingerprint|ref|stage|pack|push|exists ...');
    process.exit(2);
}
