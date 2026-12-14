import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// installHostSkills writes under ~/.claude: point HOME at a scratch dir before it loads.
const home = mkdtempSync(join(tmpdir(), 'agentbox-skill-docs-'));
const realHome = process.env.HOME;
process.env.HOME = home;
afterAll(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

const { resolveHostSkillsDir } = await import('../src/lib/source-checkout.js');
const { installHostSkills } = await import('../src/commands/install.js');

const skillDir = join(resolveHostSkillsDir(), 'agentbox-info');

describe('agentbox-info docs pages', () => {
  it('every TOC link in SKILL.md opens a page in docs/', () => {
    const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
    const links = [...skill.matchAll(/\]\((docs\/[^)#]+)\)/g)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(20);
    for (const rel of links) expect(existsSync(join(skillDir, rel)), rel).toBe(true);
  });

  it('every link between pages points at a page that exists', () => {
    const docs = join(skillDir, 'docs');
    for (const file of readdirSync(docs)) {
      const text = readFileSync(join(docs, file), 'utf8');
      for (const m of text.matchAll(/\]\(([a-z0-9-]+\.md)(#[^)]*)?\)/g)) {
        expect(existsSync(join(docs, m[1]!)), `${file} -> ${m[1]}`).toBe(true);
      }
    }
  });

  it('agentbox install puts the docs folder beside SKILL.md', () => {
    const res = installHostSkills({ quiet: true });
    const dest = join(home, '.claude', 'skills', 'agentbox-info');
    expect(res.written).toContain(join(dest, 'docs'));
    expect(existsSync(join(dest, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(dest, 'docs', 'quickstart.md'))).toBe(true);
  });
});
