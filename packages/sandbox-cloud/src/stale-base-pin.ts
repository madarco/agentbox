import { providerWarning } from '@agentbox/core';

/**
 * True for a name our own bakes give an agentless base snapshot
 * (`agentbox-base-<stamp|fingerprint>[-suffix]`). A bake pins
 * `box.image<Provider>` to that name, and a bake on ANOTHER machine (a control
 * box hub) replaces the snapshot without re-pinning this machine's config, so
 * the pin can outlive the snapshot it names. Checkpoints use a different prefix
 * (`agentbox-ckpt-`), so they never match.
 */
export function looksLikeOwnBaseName(ref: string | undefined): boolean {
  return ref !== undefined && /^agentbox-base-[A-Za-z0-9]/.test(ref);
}

/** The one-line warning a provider logs when it boots the current base instead of a stale pin. */
export function staleBasePinWarning(opts: {
  provider: string;
  configKey: string;
  pinned: string;
  current: string;
  /** Shown after the name when the provider addresses snapshots by id. */
  currentId?: string | number;
}): string {
  const id = opts.currentId === undefined ? '' : ` (id ${String(opts.currentId)})`;
  return providerWarning(
    `${opts.provider}: ${opts.configKey} pins '${opts.pinned}', a base snapshot that no longer ` +
      `exists; booting the current base '${opts.current}'${id} instead. Clear the stale pin with ` +
      `\`agentbox config unset ${opts.configKey} --global\` (or --project, wherever it is set).`,
  );
}
