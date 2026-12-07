// Client-side types and helpers for the MCP servers page. The shapes come from
// the contract (@agentbox/hub-api), type-only, so the client bundle never pulls
// the backend modules in.
import type {
  McpCallRecordView,
  McpCompareRowView,
  McpCompareView,
  McpInstallTargetView,
  McpListingView,
  McpLiveToolView,
  McpPullResultView,
  McpSendResultView,
  McpServerRecordView,
  McpTestResultView,
} from '@agentbox/hub-api';

export type {
  McpCallRecordView,
  McpCompareRowView,
  McpCompareView,
  McpInstallTargetView,
  McpListingView,
  McpLiveToolView,
  McpPullResultView,
  McpSendResultView,
  McpServerRecordView,
  McpTestResultView,
};

export type McpPlacement = 'box' | 'hub' | 'pc';
export type McpTransport = 'stdio' | 'http' | 'sse';

export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const PLACEMENT_HELP: Record<McpPlacement, string> = {
  box: 'Runs in the box. Its key is copied into the box, for that server only. Calls are not gated.',
  hub: 'The hub calls it with the real key or login. The box never holds the credential; every call is checked against the tool policy.',
  pc: 'Runs on one of your PCs. Its key stays on that PC, and the PC must grant it (agentbox mcp grant).',
};

export const TARGET_LABEL: Record<McpInstallTargetView, string> = {
  claude: 'Claude Code (~/.claude.json)',
  codex: 'Codex (~/.codex/config.toml)',
  opencode: 'OpenCode (~/.config/opencode/opencode.json)',
  'mcp.json': 'Shared (~/.config/mcp/mcp.json)',
};

export const ALL_TARGETS: McpInstallTargetView[] = ['claude', 'codex', 'opencode', 'mcp.json'];

/** A window event the page sends with the library's size, for the sidebar's count. */
export const MCP_COUNT_EVENT = 'agentbox:mcp-count';
