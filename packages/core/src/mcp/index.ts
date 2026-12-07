export {
  AGENTBOX_MCP_ARGS,
  AGENTBOX_MCP_COMMAND,
  AGENTBOX_MCP_SERVER_NAME,
  applyMcpRegistration,
  mcpJsonEntry,
  parseAgentMcpSpec,
  removeMcpRegistration,
  type McpRegistrationResult,
} from './registration.js';

/**
 * The relay RPC a box's `agentbox-ctl mcp` sends each JSON-RPC message over:
 * `{message}` in, `{message}` out (`null` for a notification). Routed like
 * `history.*` on docker `/rpc` and the cloud executor.
 */
export const MCP_RPC_METHOD = 'mcp.message';

export { runMcpStdioBridge, type McpForward } from './bridge.js';
export type {
  McpApprovalRequest,
  McpBoxHandler,
  McpBoxScope,
  McpBoxSkills,
  McpProxyHandler,
} from './types.js';

export {
  MCP_DEFAULT_FORWARD_TIMEOUT_MS,
  MCP_FORWARD_MARGIN_MS,
  MCP_MAX_FORWARD_TIMEOUT_MS,
  MCP_MIN_FORWARD_TIMEOUT_MS,
  MCP_PLACEMENTS,
  MCP_SECRET_KEY_RE,
  MCP_SERVER_NAME_RE,
  MCP_TRANSPORTS,
  canonicalMcpJson,
  computeMcpVersion,
  looksLikeSecretKey,
  mcpForwardTimeoutMs,
  mcpSecretRefs,
  mcpServerNameProblem,
  parseMcpServerInput,
  type McpPlacement,
  type McpSecretStatus,
  type McpServerDef,
  type McpServerInput,
  type McpServerSource,
  type McpToolPolicy,
  type McpTransport,
  type McpValue,
} from './server-def.js';
export {
  MCP_OAUTH_PREFIX,
  MCP_SCOPE,
  MCP_SECRETS_PREFIX,
  MCP_SEEDED_MARKER,
  MCP_VERSION_KEY_PATH,
  MCP_SERVERS_PREFIX,
  McpLibraryError,
  deleteMcpServer,
  listMcpServers,
  markMcpSeeded,
  mcpOauthPath,
  mcpSecretPath,
  mcpServerPath,
  patchMcpServer,
  putMcpServer,
  readMcpServer,
  resolveMcpValues,
  setMcpSecrets,
  type McpLibraryErrorCode,
  type McpLibraryStore,
  type McpListing,
  type McpServerRecord,
  type ResolvedMcpValues,
} from './library.js';

export {
  MCP_CLIENT_PROTOCOL_VERSION,
  McpUpstreamError,
  McpUpstreamSession,
  type FetchLike,
  type JsonRpcMessage,
  type McpInitializeResult,
  type McpUpstreamOptions,
} from './upstream/client.js';
export {
  readSse,
  SSE_MAX_EVENT_BYTES,
  SSE_MAX_LINE_BYTES,
  type SseEvent,
} from './upstream/sse.js';
export { readCappedJson, readCappedText } from './upstream/body.js';
export {
  checkFetchTarget,
  guardedFetch,
  isNonPublicAddress,
  McpFetchRefused,
  type GuardOptions,
  type ResolveHost,
} from './upstream/guarded-fetch.js';
export {
  matchesToolGlob,
  resolveToolPolicy,
  summarizeToolArguments,
  type McpToolAnnotations,
  type McpToolDecision,
  type McpToolPolicyResult,
} from './upstream/policy.js';
export {
  buildAuthorizeUrl,
  canonicalResource,
  createPkce,
  discoverOAuth,
  exchangeOAuthCode,
  McpOAuthError,
  oauthState,
  oauthTokenExpired,
  refreshOAuthTokens,
  registerOAuthClient,
  resourceMetadataFromChallenge,
  type McpOAuthDiscovery,
  type McpOAuthRecord,
  type McpOAuthServerMeta,
  type McpOAuthTokens,
  type McpPkce,
} from './upstream/oauth.js';
