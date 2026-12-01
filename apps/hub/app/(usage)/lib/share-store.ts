import { join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import { fileShareStore, type ShareStore } from './usage-share';

/**
 * The shares this hub made, with their delete secrets (0600). One per process: each
 * route may be bundled with its own copy of this module, and the store serializes
 * its read-modify-write only within one instance.
 */
export const shareStore: ShareStore = (globalThis.__AGENTBOX_HUB_SHARE_STORE ??= fileShareStore(
  join(STATE_DIR, 'hub', 'share.json'),
));
