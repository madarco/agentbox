import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boxInstructionsBlock } from '@agentbox/core';
import { BOX_SYSTEM_PROMPT_PATH, buildCodexAgentsOverrideScript } from '../src/docker-sync.js';

describe('buildCodexAgentsOverrideScript', () => {
  it("folds the box facts but never the owner's block (docker shares this file between boxes)", () => {
    const dir = mkdtempSync(join(tmpdir(), 'abx-codex-ovr-'));
    try {
      const facts = join(dir, 'CLAUDE.md');
      writeFileSync(facts, `# Box facts\n\nfact one\n\n${boxInstructionsBlock('alice only')}`);
      writeFileSync(join(dir, 'AGENTS.md'), 'my global agents');
      const script = buildCodexAgentsOverrideScript(dir).replace(
        `BOX=${BOX_SYSTEM_PROMPT_PATH}`,
        `BOX=${facts}`,
      );
      execFileSync('sh', ['-c', script]);
      const ovr = readFileSync(join(dir, 'AGENTS.override.md'), 'utf8');
      expect(ovr).toContain('fact one');
      expect(ovr).toContain('my global agents');
      expect(ovr).not.toContain('alice only');
      expect(ovr).not.toContain('agentbox:box-instructions');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
