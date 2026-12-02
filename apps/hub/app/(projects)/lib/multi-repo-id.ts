// Multi-repo project ids, dependency-free: the procedures import this, and the
// route bundle must not pull the store's relay imports in with it.
import { randomBytes } from 'node:crypto';

/** Every multi-repo project id starts with this; a folder hash or repo key never does. */
export const MULTI_REPO_ID_PREFIX = 'mr-';
const ID_RE = /^mr-[0-9a-f]{16}$/;

export function isMultiRepoProjectId(id: string): boolean {
  return ID_RE.test(id);
}

export function newMultiRepoProjectId(): string {
  return `${MULTI_REPO_ID_PREFIX}${randomBytes(8).toString('hex')}`;
}
