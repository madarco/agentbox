import { boxOwningHubIsLocal, type BoxRecord } from '@agentbox/core';
import { DEFAULT_BOX_IMAGE, imageExists } from './image.js';

export type HelperImageCandidate = Pick<BoxRecord, 'provider' | 'image'> & {
  cloud?: BoxRecord['cloud'];
};

/**
 * The recorded images of the candidates that are docker containers on THIS
 * machine, in order, without repeats. Every other provider records a snapshot /
 * template / base name, and remote-docker (or a docker box a control box built)
 * an image on another engine, none of which `docker run` here can start.
 */
export function localDockerImages(
  candidates: ReadonlyArray<HelperImageCandidate | undefined>,
): string[] {
  const out: string[] = [];
  for (const box of candidates) {
    if (!box?.image || out.includes(box.image)) continue;
    if ((box.provider ?? 'docker') !== 'docker' || !boxOwningHubIsLocal(box)) continue;
    out.push(box.image);
  }
  return out;
}

/** The docker image this machine's config resolves for docker boxes. */
async function configuredDockerImage(): Promise<string> {
  try {
    const { loadEffectiveConfig, resolveBoxImage } = await import('@agentbox/config');
    const cfg = await loadEffectiveConfig(process.cwd());
    return resolveBoxImage(cfg.effective, 'docker') || DEFAULT_BOX_IMAGE;
  } catch {
    return DEFAULT_BOX_IMAGE;
  }
}

export interface LocalHelperImageDeps {
  exists?: (ref: string) => Promise<boolean>;
  fallback?: () => Promise<string>;
}

/**
 * The image for a throwaway LOCAL docker container that reads or writes a docker
 * volume (agent config, credentials): the first candidate local docker box whose
 * image is present here (a record can outlive its container and image), else the
 * docker base image the config resolves. Never a non-docker box's recorded image.
 */
export async function localHelperImage(
  candidates: ReadonlyArray<HelperImageCandidate | undefined>,
  deps: LocalHelperImageDeps = {},
): Promise<string> {
  const exists = deps.exists ?? imageExists;
  for (const image of localDockerImages(candidates)) {
    if (await exists(image)) return image;
  }
  return (deps.fallback ?? configuredDockerImage)();
}
