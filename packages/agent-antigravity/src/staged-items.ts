/**
 * Map Antigravity's pull labels to paths relative to `~/.gemini`. The pull
 * labels the default group's items (`antigravity-cli`) by bare name and every
 * other group's as `<group>/<name>`, so only a bare label needs its dir.
 */

import type { StagedItem } from '@agentbox/sandbox-core';

const DEFAULT_GROUP = 'antigravity-cli';

export function antigravityStagedItems(newItems: string[]): StagedItem[] {
  return newItems.map((label) => ({
    rel: label.includes('/') ? label : `${DEFAULT_GROUP}/${label}`,
    label,
    kind: 'file' as const,
  }));
}
