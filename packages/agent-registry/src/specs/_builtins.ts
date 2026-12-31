/**
 * The built-in rows, in their own module so `plugin-agents.ts` can check a
 * plugin against them without importing `index.ts` (which imports it).
 */
import type { AgentSyncSpec } from '@agentbox/core';
import { claudeSpec } from './claude.js';
import { codexSpec } from './codex.js';
import { exampleSpec } from './example.js';
import { openclawSpec } from './openclaw.js';
import { opencodeSpec } from './opencode.js';
import { piSpec } from './pi.js';
import { antigravitySpec } from './antigravity.js';

/**
 * Canonical order — claude first, matching the order these rows had when they
 * lived in one table. `list`, the dashboard and the pickers all present agents
 * in this order, so it is a user-visible fact, not an implementation detail.
 */
export const BUILTIN_AGENT_SPECS: readonly AgentSyncSpec[] = [
  claudeSpec,
  codexSpec,
  opencodeSpec,
  piSpec,
  antigravitySpec,
  openclawSpec,
  exampleSpec,
];
