// The skills slice of the host backend: the library operations that need more
// than custody (skills-backend.ts) and the hub <-> PC comparison (skills-pc.ts),
// wired to custody and the relay. createHubBackend spreads it into HubBackend.
import type { RelayServerHandle } from '@agentbox/relay';
import { createSkillsBackend, type SkillsBackend, type SkillsBackendDeps } from './skills-backend';
import { createPcSkillsBackend, type PcSkillsBackend } from './skills-pc';
import { pcSkillsDeps } from './skills-pc-wiring';

export interface HubSkillsBackend extends SkillsBackend, PcSkillsBackend {}

export function createHubSkillsBackend(
  handle: RelayServerHandle,
  boxes: Pick<SkillsBackendDeps, 'boxIds' | 'probeState' | 'exec'>,
): HubSkillsBackend {
  const skills = createSkillsBackend({
    store: () => globalThis.__AGENTBOX_HUB_CUSTODY ?? null,
    maxTarballBytes: () => globalThis.__AGENTBOX_HUB_CUSTODY_MAX_BLOB_BYTES,
    ...boxes,
    log: (m) => console.warn(`[hub] ${m}`),
  });
  const pcSkills = createPcSkillsBackend(
    pcSkillsDeps(handle, {
      store: () => globalThis.__AGENTBOX_HUB_CUSTODY ?? null,
      maxTarballBytes: () => globalThis.__AGENTBOX_HUB_CUSTODY_MAX_BLOB_BYTES,
      skillsChanged: (names) => skills.skillsChanged(names),
      skillsRepaired: (names) => skills.skillsRepaired(names),
    }),
  );
  return { ...skills, ...pcSkills };
}
