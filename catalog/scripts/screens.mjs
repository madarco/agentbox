#!/usr/bin/env node
/*
 * Builds the screen catalog: screens/index.html, from screens/catalog.mjs (one
 * entry per screen) and screens/setups.mjs (how to start each environment).
 * See README.md.
 *
 *   pnpm screens               # build, and list what is wrong
 *   pnpm screens open          # build and open it in the browser
 *   pnpm screens check         # build, and fail if anything is wrong
 *   pnpm screens serve         # build and serve it at http://127.0.0.1:3124/screens/
 *   pnpm screens retake [id]   # run the shoot commands again: every entry, one id, or an id prefix (hub/, tray/, cli/)
 *   pnpm screens retake [id] --scenario simple   # only the files of one scenario
 *   pnpm screens upload [prefix]       # put the shots that changed into the blob store, update shots.manifest.json
 *   pnpm screens pull [prefix]         # download the shots missing here (--force: also replace ones changed here)
 *
 * The pictures are not in git: shots.manifest.json is (scripts/shots-store.mjs).
 */
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { localSha, localShots, pull, readManifest, upload } from "./shots-store.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const shots = join(root, "shots");
const DOCS = join(root, "../apps/web/public/screenshots");
const { SCREENS, TOPICS } = await import(join(root, "screens/catalog.mjs"));
const { SETUPS } = await import(join(root, "screens/setups.mjs"));
const { SCENARIOS } = await import(join(root, "fixtures/scenarios.mjs"));
const frameSource = readFileSync(join(root, "scripts/frame.mjs"), "utf8");

/* "docs:x.png" is a docs-site screenshot; anything else is under shots/. */
const pathOf = (file) => (file.startsWith("docs:") ? join(DOCS, file.slice(5)) : join(shots, file));
const urlOf = (file) => (file.startsWith("docs:") ? "../../apps/web/public/screenshots/" + file.slice(5) : "../shots/" + file);
const repoPath = (file) => (file.startsWith("docs:") ? "apps/web/public/screenshots/" + file.slice(5) : "catalog/shots/" + file);

const argv = process.argv.slice(2);
const force = argv.includes("--force") && argv.splice(argv.indexOf("--force"), 1).length > 0;
const at = argv.indexOf("--scenario");
const onlyScenario = at === -1 ? null : argv.splice(at, 2)[1];
if (onlyScenario !== null && !SCENARIOS[onlyScenario]) throw new Error(`unknown scenario "${onlyScenario}": ${Object.keys(SCENARIOS).join(", ")}`);
const mode = argv[0];
/* A file not taken on purpose yet (a tray scenario the tray repo has to add). */
const pending = (f) => f.check?.startsWith("Not taken yet");
const scenarioOf = (f) => f.scenario ?? "full";

if (mode === "upload") await upload(argv[1]);
if (mode === "pull") await pull(argv[1], { force });

if (mode === "retake") {
  const want = argv[1];
  const list = SCREENS.filter((s) => !want || s.id === want || s.id.startsWith(want));
  let failed = 0;
  for (const s of list)
    for (const f of s.files) {
      /* A pending picture needs its environment to land first; drop its check to take it. */
      if (!f.shoot || pending(f) || (onlyScenario && scenarioOf(f) !== onlyScenario)) continue;
      console.log(`\n$ ${f.shoot}`);
      const r = spawnSync("sh", ["-c", f.shoot.replace(/^pnpm /, "pnpm -s ")], { cwd: root, stdio: "inherit" });
      if (r.status !== 0) failed++;
    }
  if (failed) {
    console.error(`\n${failed} shot(s) failed`);
    process.exit(1);
  }
}

/* PNG size from its IHDR, so the gallery and the export know each picture's shape. */
function size(path) {
  const b = readFileSync(path);
  if (b.toString("ascii", 1, 4) !== "PNG") return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

const manifest = readManifest();
const problems = [];
const ids = new Set();
const listed = new Set();
for (const s of SCREENS) {
  if (ids.has(s.id)) problems.push(`${s.id}: the id is used twice`);
  ids.add(s.id);
  if (!TOPICS.includes(s.topic)) problems.push(`${s.id}: topic "${s.topic}" is not in TOPICS`);
  if (!SETUPS[s.setup]) problems.push(`${s.id}: setup "${s.setup}" is not in setups.mjs`);
  if (!s.files?.length) problems.push(`${s.id}: no files`);
  for (const f of s.files ?? []) {
    const sc = scenarioOf(f);
    if (!SCENARIOS[sc]) problems.push(`${s.id}: ${f.file} has unknown scenario "${sc}"`);
    /* The scenario is in the name: hub/skills.png is full, hub/skills.simple.png is simple. */
    const dotted = /\.([\w-]+)\.\w+$/.exec(f.file)?.[1];
    const suffix = dotted && SCENARIOS[dotted] ? dotted : "full";
    if (!f.file.startsWith("docs:") && suffix !== sc) problems.push(`${s.id}: ${f.file} is scenario ${sc}, so its name should end .${sc === "full" ? "png" : sc + ".png"}`);
    const here = existsSync(pathOf(f.file));
    if (f.file.startsWith("docs:")) {
      if (here) Object.assign(f, size(pathOf(f.file)));
      else if (!pending(f)) problems.push(`${s.id}: ${repoPath(f.file)} does not exist`);
    } else {
      /* The manifest is the picture of record; a local copy only has to match it. */
      const m = manifest[f.file];
      if (m) Object.assign(f, { w: m.width, h: m.height, remote: m.url });
      else if (here) Object.assign(f, size(pathOf(f.file)));
      if (!m && !pending(f)) problems.push(`${s.id}: ${repoPath(f.file)} ${here ? "is not in shots.manifest.json" : "does not exist"}: run pnpm screens upload`);
      else if (m && here && localSha(f.file) !== m.sha256) problems.push(`${s.id}: ${repoPath(f.file)} not uploaded: run pnpm screens upload`);
    }
    if (listed.has(f.file)) problems.push(`${s.id}: ${f.file} is in two entries`);
    listed.add(f.file);
  }
}
for (const s of SCREENS) if (s.from && !ids.has(s.from)) problems.push(`${s.id}: from "${s.from}" is not a screen`);

/* Every picture under shots/, and in the manifest, belongs to an entry. */
for (const file of localShots()) if (!listed.has(file)) problems.push(`shots/${file} is not in the catalog`);
for (const file of Object.keys(manifest)) if (!listed.has(file) && !existsSync(pathOf(file))) problems.push(`shots.manifest.json: ${file} is not in the catalog`);

const screens = SCREENS.map((s) => ({
  ...s,
  files: s.files.map((f) => ({ ...f, scenario: scenarioOf(f), missing: !f.remote && !existsSync(pathOf(f.file)), url: urlOf(f.file), path: repoPath(f.file) })),
}));
const scenarios = Object.entries(SCENARIOS).map(([name, x]) => ({ name, about: x.about }));
const data = { screens, setups: SETUPS, topics: TOPICS, scenarios };
const page = readFileSync(join(root, "screens/template.html"), "utf8")
  .replace("const DATA = __DATA__;", () => `const DATA = ${JSON.stringify(data).replace(/</g, "\\u003c")};`)
  .replace("/* __FRAME__ */", () => frameSource.replace(/^export /gm, ""));
const out = join(root, "screens/index.html");
writeFileSync(out, page);

const files = SCREENS.reduce((n, s) => n + s.files.length, 0);
const notYet = SCREENS.reduce((n, s) => n + s.files.filter((f) => pending(f) && !f.remote && !existsSync(pathOf(f.file))).length, 0);
console.log(`screens/index.html: ${SCREENS.length} screens, ${files} files${notYet ? ` (${notYet} not taken yet)` : ""}`);
for (const p of problems) console.error(`  ! ${p}`);

if (mode === "open") spawnSync("open", [out]);
if (mode === "check" && problems.length) process.exit(1);

/* For previews that cannot open a file: the gallery and its pictures only. */
if (mode === "serve") {
  const types = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp" };
  const port = Number(process.env.PORT ?? 3124);
  const repo = join(root, "..");
  createServer((req, res) => {
    let path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (path === "/" || path === "/screens") return res.writeHead(302, { location: "/catalog/screens/" }).end();
    if (path === "/catalog/screens/") path = "/catalog/screens/index.html";
    const file = join(repo, path);
    const ok =
      (path === "/catalog/screens/index.html" || path.startsWith("/catalog/shots/") || path.startsWith("/apps/web/public/screenshots/")) &&
      types[extname(file)];
    if (!ok || !existsSync(file)) return res.writeHead(404).end("not found");
    res.writeHead(200, { "content-type": types[extname(file)] }).end(readFileSync(file));
  }).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/catalog/screens/`));
}
