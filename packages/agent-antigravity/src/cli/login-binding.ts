/** Binds Antigravity's login spec to its docker surface. */
import type { DockerRun } from '@agentbox/sandbox-docker';
import { withLoginDefaults, type AgentLoginBinding } from '@agentbox/cli-kit';
import {
  buildAntigravityLoginRunArgv,
  SHARED_ANTIGRAVITY_VOLUME,
  volumeHasAntigravityAuth,
} from '../docker-sync.js';
import { ANTIGRAVITY_LOGIN_SPEC } from './login.js';

export function antigravityLoginBinding(o: {
  image: string;
  volume?: string;
  extraArgs?: string[];
  docker?: DockerRun;
}): AgentLoginBinding {
  const volume = o.volume ?? SHARED_ANTIGRAVITY_VOLUME;
  const { image } = o;
  const extraArgs = withLoginDefaults(ANTIGRAVITY_LOGIN_SPEC, o.extraArgs ?? []);
  return {
    spec: ANTIGRAVITY_LOGIN_SPEC,
    dockerArgv: buildAntigravityLoginRunArgv({ volume, image, extraArgs }),
    verify: () => volumeHasAntigravityAuth(volume, image, o.docker),
  };
}
