/**
 * Antigravity's guided-login detector. agy's headless sign-in waits for a code
 * pasted from a browser on another device, and the first run then shows
 * Google's terms in agy's own TUI: neither is a prompt the host should answer,
 * so `detect` returns null and every login hands agy the user's terminal.
 */

import type { AgentLoginSpec } from '@agentbox/cli-kit';

export const ANTIGRAVITY_LOGIN_SPEC: AgentLoginSpec = {
  agent: 'antigravity',
  defaultArgs: [],
  detect: () => null,
};
