import { defineAgentModule, type AgentModule } from '@agentbox/cli-kit';
import { ANTIGRAVITY_LOGIN_SPEC } from './login.js';
import { antigravityRuntime } from './runtime.js';

// No `teleport`: the registry declares `caps.teleport: 'stub'`, and
// `prepareTeleport` refuses on that capability with the spec's reason.
export const agentModule: AgentModule = defineAgentModule('antigravity', {
  login: ANTIGRAVITY_LOGIN_SPEC,
  runtime: antigravityRuntime,
});
