/*
 * The pictures live in a Vercel Blob store (agentbox-screens, public), not in
 * git. Git keeps shots.manifest.json: for each picture under shots/ its blob
 * URL, sha256, size in bytes and pixel size.
 *
 *   pnpm screens upload [prefix]   # put every local shot that differs from the manifest
 *   pnpm screens pull [prefix]     # download the shots missing or out of date here
 *
 * Blobs are content-addressed (catalog/<surface>/<name>.<sha8>.png) and never
 * deleted, so an old manifest keeps working.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SHOTS = join(root, "shots");
export const MANIFEST = join(root, "shots.manifest.json");
/* What this checkout last uploaded or pulled, per file: tells a picture
   someone else replaced since (pull it) from one retaken here (keep it). */
const SYNCED = join(root, ".cache/shots-synced.json");

const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));

export const readManifest = () => readJson(MANIFEST);
export const writeManifest = (m) => writeFileSync(MANIFEST, JSON.stringify(sorted(m), null, 2) + "\n");
const readSynced = () => readJson(SYNCED);
const writeSynced = (s) => {
  mkdirSync(dirname(SYNCED), { recursive: true });
  writeFileSync(SYNCED, JSON.stringify(sorted(s), null, 2) + "\n");
};

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/* PNG size from its IHDR. */
export function pngSize(buf) {
  if (buf.toString("ascii", 1, 4) !== "PNG") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/* Every picture under shots/, as "hub/skills.png". */
export function localShots(dir = SHOTS) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? localShots(p) : /\.(png|jpe?g|webp)$/.test(name) ? [relative(SHOTS, p)] : [];
  });
}

/* The local picture's hash, or null when it isn't here. */
export const localSha = (file) => (existsSync(join(SHOTS, file)) ? sha256(readFileSync(join(SHOTS, file))) : null);

/* BLOB_READ_WRITE_TOKEN from the environment, else from apps/web/.env.local
   (git-ignored, written by `vercel env pull`): this checkout's, then the main
   checkout's, so a worktree finds it too. Never printed. */
function blobToken() {
  if (process.env.BLOB_READ_WRITE_TOKEN) return process.env.BLOB_READ_WRITE_TOKEN;
  const repos = [join(root, "..")];
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim();
    repos.push(dirname(common));
  } catch {}
  for (const repo of repos) {
    const env = join(repo, "apps/web/.env.local");
    if (!existsSync(env)) continue;
    const line = readFileSync(env, "utf8")
      .split("\n")
      .find((l) => /^\s*(export\s+)?BLOB_READ_WRITE_TOKEN\s*=/.test(l));
    if (line) return line.slice(line.indexOf("=") + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  throw new Error("No BLOB_READ_WRITE_TOKEN: set it, or run `vercel env pull` in apps/web (README.md, Pictures).");
}

export async function upload(prefix = "") {
  const manifest = readManifest();
  const synced = readSynced();
  const todo = localShots().filter((f) => f.startsWith(prefix));
  let token;
  let put;
  let sent = 0;
  for (const file of todo) {
    const buf = readFileSync(join(SHOTS, file));
    const sha = sha256(buf);
    if (manifest[file]?.sha256 === sha) {
      synced[file] = sha;
      continue;
    }
    token ??= blobToken();
    put ??= (await import("@vercel/blob")).put;
    const pathname = `catalog/${file.replace(/\.(\w+)$/, `.${sha.slice(0, 8)}.$1`)}`;
    const blob = await put(pathname, buf, { access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: "image/png", token });
    const { width, height } = pngSize(buf) ?? {};
    manifest[file] = { url: blob.url, sha256: sha, bytes: buf.length, width, height };
    synced[file] = sha;
    writeManifest(manifest);
    sent++;
    console.log(`  ↑ ${file}`);
  }
  writeSynced(synced);
  console.log(`upload: ${sent} sent, ${todo.length - sent} already in the store`);
}

/* A picture is pulled when it is missing here, or when it is the one this
   checkout last synced and the manifest has moved on. A picture changed here
   is kept (unless force): upload it, or delete it and pull. */
export async function pull(prefix = "", { force = false } = {}) {
  const manifest = readManifest();
  const synced = readSynced();
  let got = 0;
  const kept = [];
  for (const [file, entry] of Object.entries(manifest)) {
    if (!file.startsWith(prefix)) continue;
    const here = localSha(file);
    if (here === entry.sha256) {
      synced[file] = here;
      continue;
    }
    if (here && here !== synced[file] && !force) {
      kept.push(file);
      continue;
    }
    const res = await fetch(entry.url);
    if (!res.ok) throw new Error(`${file}: ${entry.url} answered ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (sha256(buf) !== entry.sha256) throw new Error(`${file}: the download does not match the manifest's sha256`);
    mkdirSync(dirname(join(SHOTS, file)), { recursive: true });
    writeFileSync(join(SHOTS, file), buf);
    synced[file] = entry.sha256;
    got++;
    console.log(`  ↓ ${file}`);
  }
  writeSynced(synced);
  console.log(`pull: ${got} downloaded`);
  for (const file of kept) console.warn(`  ! shots/${file} changed here: kept (pnpm screens upload, or pull --force to replace it)`);
}
