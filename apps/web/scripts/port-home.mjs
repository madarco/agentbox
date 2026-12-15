// Ports the marketing home from the sibling design folder (which lives outside
// this repo) into public/: home.html, the hub demo it frames, its icons and the
// install SKILL.md the page links to.
//
//   node scripts/port-home.mjs [path/to/agentbox-design]
//
// Run by hand when the design changes, then commit the output. The design runs
// on CDN Tailwind, dev React and in-browser Babel; this compiles all three so
// the page ships static files only.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const design = resolve(process.argv[2] ?? join(web, '../../../agentbox-design'));
const PAGE = 'AgentBox Home v8.html';
const DMG = 'https://github.com/madarco/agentbox/releases/download/tray-latest/AgentBox.dmg';
const read = (p) => readFileSync(join(design, p), 'utf8');
const pub = (p) => join(web, 'public', p);

/** Replace `from` with `to`, failing when the design no longer contains it. */
function swap(text, from, to) {
  // A function, so a `$$` or `$&` in the inlined scripts is kept as written.
  const out = text.replaceAll(from, () => to);
  if (out === text) throw new Error(`port-home: the design no longer contains ${from}`);
  return out;
}

const tmp = mkdtempSync(join(tmpdir(), 'port-home-'));
try {
  execFileSync(
    'npm',
    [
      'install',
      '--silent',
      '--no-audit',
      '--no-fund',
      '--prefix',
      tmp,
      // The versions the design loads from its CDNs.
      '@babel/standalone@7.29.0',
      'react@18.3.1',
      'react-dom@18.3.1',
      'tailwindcss@3.4.17',
      'esbuild@0.25.12',
      'purgecss@7.0.2',
    ],
    { stdio: 'inherit' },
  );
  const require = createRequire(join(tmp, 'index.js'));
  const icons = await downloadIcons();
  await home(require, icons);
  hubDemo(require);
  // The home's Prompt tab asks an agent to read agent-box.sh/SKILL.md.
  copyFileSync(join(design, 'SKILL.md'), pub('SKILL.md'));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

/** Third-party icons the page hotlinks, stored locally: url → public path. */
async function downloadIcons() {
  mkdirSync(pub('assets/brands'), { recursive: true });
  // Only brand icons: the footer's directory badges stay hotlinked, as the directories ask.
  const urls = new Set(
    [...read(PAGE).matchAll(/src="(https:\/\/[^"]+)"/g)]
      .map((m) => m[1])
      .filter((url) => /simpleicons\.org\/|-original\.svg$/.test(url)),
  );
  const map = new Map();
  for (const url of urls) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`port-home: ${res.status} for ${url}`);
    const name =
      /simpleicons\.org\/([a-z0-9]+)/.exec(url)?.[1] ?? /([a-z]+)-original\.svg$/.exec(url)?.[1];
    if (!name) throw new Error(`port-home: no icon name in ${url}`);
    writeFileSync(pub(`assets/brands/${name}.svg`), (await res.text()).trimEnd() + '\n');
    map.set(url, `/assets/brands/${name}.svg`);
  }
  return map;
}

async function home(require, icons) {
  let html = read(PAGE);
  const title = /<title>(.*?)<\/title>/.exec(html)[1];
  const description = /<meta name="description" content="(.*?)"/.exec(html)[1];
  const fonts = /<link href="(https:\/\/fonts\.googleapis\.com[^"]+)" rel="stylesheet" \/>/.exec(
    html,
  )[0];

  // feature-widgets is shared with older designs: keep only what this page uses.
  const { PurgeCSS } = require('purgecss');
  const widgetsJs = widgets(read('feature-widgets.js'));
  const [purged] = await new PurgeCSS().purge({
    content: [{ raw: html + widgetsJs + read('home-v8.js'), extension: 'html' }],
    css: [{ raw: read('feature-widgets.css') }],
    keyframes: true,
  });
  const css = `${purged.css.trim()}\n\n${read('home-v8.css').trim()}\n\n${read('game-v7.css').trim()}`;

  const head = `<title>${title}</title>
<meta name="description" content="${description}" />
<link rel="canonical" href="https://agent-box.sh/" />

<!-- Open Graph / social sharing -->
<meta property="og:type" content="website" />
<meta property="og:site_name" content="AgentBox" />
<meta property="og:url" content="https://agent-box.sh/" />
<meta property="og:title" content="${title}" />
<meta property="og:description" content="${description}" />
<meta property="og:image" content="https://agent-box.sh/home-og" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:alt" content="${title}" />

<!-- Twitter card -->
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${title}" />
<meta name="twitter:description" content="${description}" />
<meta name="twitter:image" content="https://agent-box.sh/home-og" />
<meta name="twitter:creator" content="@madarco" />

<link rel="icon" type="image/svg+xml" href="/logo.svg" />
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />
<link rel="apple-touch-icon" sizes="256x256" href="/favicon-256x256.png" />
<link rel="manifest" href="/site.webmanifest" />
<meta name="theme-color" content="#f6f6f3" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
${fonts}
<style>
${css}
</style>
</head>`;
  const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1.0" />\n';
  const from = html.indexOf(viewport) + viewport.length;
  html = html.slice(0, from) + head + html.slice(html.indexOf('</head>') + '</head>'.length);

  for (const [url, path] of icons) html = swap(html, `src="${url}"`, `src="${path}"`);
  html = swap(html, 'src="assets/', 'src="/assets/');
  if (html.includes('srcset="assets/')) html = swap(html, 'srcset="assets/', 'srcset="/assets/');
  for (const file of new Set(
    [...(html + read('home-v8.js')).matchAll(/"\/?assets\/([\w.-]+)(?:\?[^"]*)?"/g)].map(
      (m) => m[1],
    ),
  )) {
    copyFileSync(join(design, 'assets', file), pub(`assets/${file}`));
  }
  html = swap(html, 'data-src="hub-embed-v8.html"', 'data-src="/hub-demo/index.html"');
  // The button says .dmg, so it downloads the file instead of opening the release page.
  html = swap(html, 'href="https://github.com/madarco/agentbox/releases/latest"', `href="${DMG}"`);

  const inline = (js) => `<script>\n${js.trim()}\n</script>`;
  const scripts = {
    'feature-widgets.js': widgetsJs,
    'pixels-v7.js': read('pixels-v7.js'),
    'home-v8.js': read('home-v8.js').replaceAll('src="assets/', 'src="/assets/'),
    'game-v7.js': read('game-v7.js'),
  };
  for (const [src, js] of Object.entries(scripts)) {
    // The design may load a script with a ?v= cache-buster.
    const tag = new RegExp(`<script src="${src.replaceAll('.', '\\.')}(?:\\?[^"]*)?"></script>`);
    html = swap(html, tag.exec(html)?.[0] ?? `<script src="${src}"></script>`, inline(js));
  }
  const left = /(?:src|srcset|href)="(?!https?:|\/|#|data:|mailto:)[^"]+"/.exec(
    html.replace(/<script>[\s\S]*?<\/script>/g, ''),
  );
  if (left) throw new Error(`port-home: unported local reference ${left[0]}`);
  writeFileSync(pub('home.html'), html.trimEnd() + '\n');
}

/** The sections of feature-widgets.js whose elements this page has. */
function widgets(js) {
  const parts = js.split(/(?=^ {2}\/\* ── )/m);
  const keep = parts.filter((p, i) => {
    if (i === 0) return true;
    const id = /getElementById\('([^']+)'\)/.exec(p)?.[1];
    return read(PAGE).includes(`id="${id}"`);
  });
  let out = keep.join('');
  if (!parts.at(-1).trimEnd().endsWith('})();')) {
    throw new Error('port-home: feature-widgets.js changed shape');
  }
  // The last section carries the closing of the outer function.
  if (keep.at(-1) !== parts.at(-1)) out = out.trimEnd() + '\n\n})();\n';
  return out;
}

function hubDemo(require) {
  const page = read('hub-embed-v8.html');
  const dir = pub('hub-demo');
  mkdirSync(dir, { recursive: true });

  const Babel = require('@babel/standalone');
  const { transformSync } = require('esbuild');
  const sources = [...page.matchAll(/<script type="text\/babel" src="([^"]+)"><\/script>/g)].map(
    (m) => m[1],
  );
  // Same presets Babel standalone applies in the browser. Each file is a classic
  // script sharing globals with the next, so they are joined, not bundled.
  const app = sources
    .map((src) => {
      let code = read(src).replace(/(?<!\/)assets\//g, '/assets/');
      // A demo must not send visitors to a GitHub App or repos that don't exist.
      code = code
        .replaceAll(
          'https://github.com/apps/agentbox-control/installations/new',
          'https://github.com/madarco/agentbox',
        )
        .replace(/"https:\/\/github\.com\/" \+ [\w.]+/g, '"https://github.com/madarco/agentbox"');
      return Babel.transform(code, { presets: ['react', 'env'], filename: src }).code;
    })
    .join('\n;\n');
  const js = transformSync(app, { minify: true, target: 'es2018' }).code;

  writeFileSync(join(tmp, 'config.cjs'), tailwindConfig(page));
  for (const src of sources) {
    mkdirSync(dirname(join(tmp, 'src', src)), { recursive: true });
    copyFileSync(join(design, src), join(tmp, 'src', src));
  }
  writeFileSync(join(tmp, 'src/page.html'), page);
  writeFileSync(
    join(tmp, 'in.css'),
    '@tailwind base;\n@tailwind components;\n@tailwind utilities;\n',
  );
  execFileSync(
    join(tmp, 'node_modules/.bin/tailwindcss'),
    [
      '-c',
      join(tmp, 'config.cjs'),
      '-i',
      join(tmp, 'in.css'),
      '-o',
      join(tmp, 'out.css'),
      '--minify',
    ],
    { cwd: tmp, stdio: 'inherit' },
  );
  const sheets = [...page.matchAll(/<link rel="stylesheet" href="(?!https?:)([^"]+)" \/>/g)].map(
    (m) => m[1],
  );
  const style = [/<style>([\s\S]*?)<\/style>/.exec(page)[1], ...sheets.map(read)].join('\n');
  // The CDN build appends its styles after the page's own, so ours do too.
  // A badge's `py-0` overrides its base `py-0.5`; Tailwind's own sort puts them the
  // other way round.
  const css = [
    transformSync(style, { loader: 'css', minify: true }).code.trimEnd(),
    readFileSync(join(tmp, 'out.css'), 'utf8').trimEnd(),
    '.py-0.py-0\\.5{padding-top:0;padding-bottom:0}',
  ].join('\n');

  const umd = (pkg) =>
    readFileSync(join(tmp, 'node_modules', pkg, 'umd', `${pkg}.production.min.js`), 'utf8');
  writeFileSync(join(dir, 'app.js'), `${umd('react')}\n${umd('react-dom')}\n${js}`);
  writeFileSync(join(dir, 'app.css'), css + '\n');

  const fonts = /<link href="https:\/\/fonts\.googleapis\.com[^>]+>/.exec(page)[0];
  const embed = /<script>\s*\/\/ Embedded[\s\S]*?<\/script>/.exec(page)[0];
  const body = /<body[^>]*>/.exec(page)[0];
  writeFileSync(
    join(dir, 'index.html'),
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${/<title>(.*?)<\/title>/.exec(page)[1]}</title>
<meta name="robots" content="noindex" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
${fonts}
${embed}
<link rel="stylesheet" href="/hub-demo/app.css" />
</head>
${body}
<div id="root"></div>
<script src="/hub-demo/app.js"></script>
</body>
</html>
`,
  );
}

function tailwindConfig(page) {
  const config = /tailwind\.config = (\{[\s\S]*?\});\s*<\/script>/.exec(page)[1];
  return `module.exports = Object.assign(${config}, { content: [${JSON.stringify(join(tmp, 'src/**/*.{jsx,html}'))}] });\n`;
}
