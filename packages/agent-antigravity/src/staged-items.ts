/**
 * Map Antigravity's pull labels to volume-relative paths. Its pull items sit in
 * two groups under `~/.gemini`, so a label is resolved to the group's subdir.
 */

import type { StagedItem } from '@agentbox/sandbox-core';

const GROUP_OF: Readonly<Record<string, string>> = {
  'settings.json': 'antigravity-cli',
  'hooks.json': 'config',
  'mcp_config.json': 'config',
  'AGENTS.md': 'config',
};

export function antigravityStagedItems(newItems: string[]): StagedItem[] {
  return newItems.map((label) => {
    const group = GROUP_OF[label];
    return {
      rel: group ? `${group}/${label}` : label,
      label,
      kind: 'file' as const,
    };
  });
}
