/**
 * `agentbox antigravity` (alias `agy`) — a shim over
 * `@agentbox/agent-antigravity/cli`, here only because the dispatch tables need
 * literal import specifiers.
 */
import { antigravityCliSpec } from '@agentbox/agent-antigravity/cli';
import { buildAgentCommand } from '../command/factory.js';

const { command, attachWrapped } = buildAgentCommand(antigravityCliSpec);

export const antigravityCommand = command;
export const attachAntigravityWrapped = attachWrapped;
