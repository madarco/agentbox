import { parse as parseYaml } from 'yaml';
import { parseProviderSpec } from './provider-spec.js';
import { KEY_REGISTRY, type KeyDescriptor, type UserConfig, UserConfigError } from './types.js';

/** An `int` key's declared `min`/`max`, when it has them. */
function assertIntRange(desc: KeyDescriptor, where: string, n: number): void {
  if ((desc.min !== undefined && n < desc.min) || (desc.max !== undefined && n > desc.max)) {
    const range =
      desc.min !== undefined && desc.max !== undefined
        ? `from ${String(desc.min)} to ${String(desc.max)}`
        : desc.min !== undefined
          ? `at least ${String(desc.min)}`
          : `at most ${String(desc.max)}`;
    throw new UserConfigError(`${where} must be ${range} (got ${String(n)})`);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Keys removed in a rename. Surfaced with a migration hint instead of a bare "unknown key". */
const RENAMED_KEYS: ReadonlyMap<string, string> = new Map([
  ['box.snapshot', 'box.hostSnapshot'],
  // Moved under the agent's own block when settings became a declared,
  // per-agent mechanism. Kept CLAUDE-named because they are Claude-specific;
  // what generalised is the plumbing, not the name.
  ['box.claudeInstall', 'claude.install'],
  ['box.claudeTui', 'claude.tui'],
]);

/**
 * Keys removed outright, with why. Loading one only warns (an old config must
 * keep working), but says what happened instead of suggesting a typo.
 */
const REMOVED_KEYS: ReadonlyMap<string, string> = new Map([
  [
    'box.daytonaClass',
    'Daytona v2 has a single sandbox class (a VM with a memory-keeping pause); delete the key',
  ],
]);

/** True for a key in {@link REMOVED_KEYS}: unknown to the registry, but unsettable. */
export function isRemovedKey(key: string): boolean {
  return REMOVED_KEYS.has(key);
}

export interface ParseOptions {
  /**
   * Called once per unknown key/section. Unknown keys are IGNORED, not fatal:
   * this parser is bundled into provider plugins (`@madarco/agentbox-provider-sdk`
   * inlines `@agentbox/config`), so a plugin pinned to an older SDK parses the
   * user's config with a stale KEY_REGISTRY. Throwing there would mean every
   * config key we add breaks every already-published plugin until it republishes.
   * Type errors and renamed keys still throw — only *unknown* keys degrade to a
   * warning.
   */
  onWarning?: (message: string) => void;
}

interface BranchSpec {
  name: string;
  /** Map of leaf-key (dot-suffix) → descriptor whose `key` starts with this branch. */
  leaves: Map<string, KeyDescriptor>;
}

const BRANCHES: Map<string, BranchSpec> = (() => {
  const out = new Map<string, BranchSpec>();
  for (const desc of KEY_REGISTRY) {
    const idx = desc.key.indexOf('.');
    if (idx < 0) {
      throw new Error(`KEY_REGISTRY entry ${desc.key} must use dot-path form (branch.leaf)`);
    }
    const branch = desc.key.slice(0, idx);
    const leaf = desc.key.slice(idx + 1);
    let entry = out.get(branch);
    if (!entry) {
      entry = { name: branch, leaves: new Map() };
      out.set(branch, entry);
    }
    entry.leaves.set(leaf, desc);
  }
  return out;
})();

/**
 * Coerce a typed YAML scalar (already typed by the YAML parser) into the
 * descriptor's expected type. Strings from the CLI go through `coerceFromString`
 * instead — that path accepts e.g. "true" or "120000".
 */
function coerceTypedValue(raw: unknown, desc: KeyDescriptor, where: string): unknown {
  if (raw === null) {
    throw new UserConfigError(`${where} must not be null (use \`agentbox config unset\` to clear)`);
  }
  switch (desc.type) {
    case 'bool':
      if (typeof raw !== 'boolean') {
        throw new UserConfigError(`${where} must be a boolean (got ${typeof raw})`);
      }
      return raw;
    case 'string':
      if (typeof raw !== 'string') {
        throw new UserConfigError(`${where} must be a string (got ${typeof raw})`);
      }
      if (raw.length === 0) {
        throw new UserConfigError(`${where} must not be empty`);
      }
      return raw;
    case 'int':
      if (typeof raw !== 'number' || !Number.isInteger(raw)) {
        throw new UserConfigError(`${where} must be an integer (got ${String(raw)})`);
      }
      assertIntRange(desc, where, raw);
      return raw;
    case 'enum':
      if (typeof raw !== 'string' || !enumValueAllowed(desc, raw)) {
        throw new UserConfigError(
          `${where} must be one of: ${desc.enumValues!.join(', ')}${desc.allowProviderSpec ? ' (or a `docker:<host>` spec)' : ''} (got ${String(raw)})`,
        );
      }
      return raw;
    case 'enum-list': {
      if (typeof raw !== 'string') {
        throw new UserConfigError(`${where} must be a comma-separated string (got ${String(raw)})`);
      }
      const unknown = enumListMembers(raw).filter((m) => !desc.enumValues!.includes(m));
      if (unknown.length > 0) {
        throw new UserConfigError(
          `${where}: unknown ${unknown.length === 1 ? 'value' : 'values'} ${unknown.join(', ')} — pick from: ${desc.enumValues!.join(', ')}`,
        );
      }
      return raw;
    }
  }
}

/**
 * Enum membership, plus the one deliberate widening: a `box.provider` may hold a
 * host-qualified `docker:<alias>` spec. Parsed rather than pattern-matched so the
 * accepted shapes cannot drift from what the CLI and hub actually resolve.
 */
/**
 * Split an `enum-list` value into its members. Trims, drops empties, dedupes.
 *
 * Spelled here rather than imported: `@agentbox/config` is a leaf package with
 * one dependency, and depending on `@agentbox/core` for four lines would invert
 * the layering that keeps it loadable from anywhere. Mirrors
 * `enumListMembers` in `@agentbox/core`.
 */
function enumListMembers(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const v = part.trim();
    if (v.length > 0) seen.add(v);
  }
  return [...seen];
}

function enumValueAllowed(desc: KeyDescriptor, raw: string): boolean {
  if (desc.enumValues!.includes(raw)) return true;
  if (!desc.allowProviderSpec) return false;
  try {
    const spec = parseProviderSpec(raw);
    return spec.remoteHost !== undefined && desc.enumValues!.includes(spec.name);
  } catch {
    return false;
  }
}

/**
 * Split a host-qualified `box.provider` (`docker:hub`) into the two keys that
 * actually store it: `box.provider` (a bare provider NAME) and
 * `box.remoteDockerHost` (the engine). The spec is a usability affordance for
 * argv and for hand-written YAML; keeping it in the stored value would mean
 * every consumer re-splitting a config string, and would force `provider`'s type
 * open to `string`. Desugaring HERE — rather than only in `agentbox config set`
 * — is what lets a hand-edited `provider: docker:hub` keep working.
 *
 * Runs per LAYER, so the two keys land together in the file that named them and
 * merge as an ordinary pair afterwards.
 */
function desugarProviderSpec(
  box: Record<string, unknown>,
  where: string,
  opts: ParseOptions,
): void {
  const raw = box['provider'];
  if (typeof raw !== 'string') return;
  let spec;
  try {
    spec = parseProviderSpec(raw);
  } catch {
    // Unreachable: coerceTypedValue already rejected an unparseable spec.
    return;
  }
  if (spec.remoteHost === undefined) return;

  const existing = box['remoteDockerHost'];
  if (typeof existing === 'string' && existing !== spec.remoteHost) {
    // The spec wins, matching how `--provider docker:<host>` has always beaten
    // the configured default. Loud, because the losing key looks live.
    opts.onWarning?.(
      `${where}.box: provider "${raw}" names host "${spec.remoteHost}", which overrides ` +
        `remoteDockerHost "${existing}" in the same file`,
    );
  }
  box['provider'] = spec.name;
  box['remoteDockerHost'] = spec.remoteHost;
}

/**
 * Parse a UserConfig document text (YAML). Malformed values (wrong type, bad
 * enum, renamed key) throw UserConfigError; unknown keys are reported to
 * `opts.onWarning` and skipped (see `ParseOptions`).
 *
 * `where` is the human-readable origin for error messages, e.g. the file path.
 * Empty / whitespace-only input parses to `{}`.
 */
export function parseUserConfig(
  text: string,
  where: string,
  opts: ParseOptions = {},
): Partial<UserConfig> {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new UserConfigError(
      `${where}: yaml parse error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (doc === null || doc === undefined) return {};
  if (!isPlainObject(doc)) {
    throw new UserConfigError(`${where}: top-level must be a mapping`);
  }
  return parseUserConfigObject(doc, where, opts);
}

/**
 * Same validation as `parseUserConfig` but starting from an already-decoded
 * object. Used when the caller has the YAML parsed (e.g. agentbox.yaml's
 * `defaults:` block).
 */
export function parseUserConfigObject(
  doc: unknown,
  where: string,
  opts: ParseOptions = {},
): Partial<UserConfig> {
  if (doc === null || doc === undefined) return {};
  if (!isPlainObject(doc)) {
    throw new UserConfigError(`${where}: must be a mapping`);
  }

  const out: Partial<UserConfig> = {};
  for (const [branchName, branchRaw] of Object.entries(doc)) {
    // Top-level `schema` is a metadata stamp written by the loader on first
    // save (future-proofs migrations). It's not a config section and never
    // appears in `EffectiveConfig`; carry it through so writers preserve it
    // round-trip, but skip the "must be a mapping" / leaf checks below.
    if (branchName === 'schema') {
      if (branchRaw !== undefined && branchRaw !== null) {
        if (typeof branchRaw !== 'number' || !Number.isInteger(branchRaw)) {
          throw new UserConfigError(
            `${where}.schema: must be an integer (got ${String(branchRaw)})`,
          );
        }
        out.schema = branchRaw;
      }
      continue;
    }
    const branchSpec = BRANCHES.get(branchName);
    if (!branchSpec) {
      opts.onWarning?.(
        `${where}: unknown config section "${branchName}" — ignored (typo, or set by a newer agentbox)`,
      );
      continue;
    }
    if (branchRaw === null || branchRaw === undefined) continue;
    if (!isPlainObject(branchRaw)) {
      throw new UserConfigError(`${where}.${branchName}: must be a mapping`);
    }
    const branchOut = parseBranchObject(branchSpec, branchName, branchRaw, '', where, opts);
    if (branchName === 'box') desugarProviderSpec(branchOut, where, opts);
    if (Object.keys(branchOut).length > 0) {
      // We've validated that each branch matches one of UserConfig's known
      // sub-objects; the indexed write keeps the union type happy.
      (out as Record<string, unknown>)[branchName] = branchOut;
    }
  }
  return out;
}

/**
 * Validate a YAML branch sub-tree against `branchSpec`'s registered leaf paths.
 * Handles nested keys like `tools.gh.enabled` — the branch is
 * `tools`, the leaf path is `gh.enabled`, so the YAML can be
 * written as a nested mapping. `qualifiedPrefix` is the dotted path walked so
 * far within the branch (empty at top level).
 */
function parseBranchObject(
  branchSpec: BranchSpec,
  branchName: string,
  raw: Record<string, unknown>,
  qualifiedPrefix: string,
  where: string,
  opts: ParseOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const qualified = qualifiedPrefix ? `${qualifiedPrefix}.${name}` : name;
    const desc = branchSpec.leaves.get(qualified);
    if (desc) {
      out[name] = coerceTypedValue(value, desc, `${where}.${desc.key}`);
      continue;
    }
    // Not a leaf — descend if it's a mapping AND a deeper leaf is registered
    // beneath this path. Otherwise the key is unknown / not in the registry.
    if (isPlainObject(value) && branchHasLeafBelow(branchSpec, qualified)) {
      const sub = parseBranchObject(branchSpec, branchName, value, qualified, where, opts);
      if (Object.keys(sub).length > 0) out[name] = sub;
      continue;
    }
    // A rename still throws: the old name was valid in every older registry, so
    // this can't be a forward-compat miss — it's a real migration the user must do.
    const renamedTo = RENAMED_KEYS.get(`${branchName}.${qualified}`);
    if (renamedTo) {
      throw new UserConfigError(
        `${where}.${branchName}.${qualified} was renamed to ${renamedTo} — update your config`,
      );
    }
    const removedWhy = REMOVED_KEYS.get(`${branchName}.${qualified}`);
    opts.onWarning?.(
      removedWhy
        ? `${where}.${branchName}.${qualified} was removed — ignored: ${removedWhy}`
        : `${where}.${branchName}: unknown key "${qualified}" — ignored (typo, or set by a newer agentbox)`,
    );
  }
  return out;
}

function branchHasLeafBelow(branchSpec: BranchSpec, prefix: string): boolean {
  const needle = `${prefix}.`;
  for (const leaf of branchSpec.leaves.keys()) {
    if (leaf.startsWith(needle)) return true;
  }
  return false;
}

/**
 * Coerce a string (e.g. typed at the CLI by `agentbox config set`) into the
 * declared type for `key`. Booleans accept true/false/yes/no/1/0 (case
 * insensitive). Returns the typed value or throws UserConfigError.
 */
export function coerceFromString(key: string, raw: string): unknown {
  const desc = lookupKeyOrThrow(key);
  switch (desc.type) {
    case 'bool': {
      const v = raw.trim().toLowerCase();
      if (v === 'true' || v === 'yes' || v === '1' || v === 'on') return true;
      if (v === 'false' || v === 'no' || v === '0' || v === 'off') return false;
      throw new UserConfigError(`${key}: expected a boolean (true/false), got "${raw}"`);
    }
    case 'string':
      if (raw.length === 0) throw new UserConfigError(`${key}: must not be empty`);
      return raw;
    case 'int': {
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n)) {
        throw new UserConfigError(`${key}: expected an integer, got "${raw}"`);
      }
      assertIntRange(desc, key, n);
      return n;
    }
    case 'enum':
      if (!enumValueAllowed(desc, raw)) {
        throw new UserConfigError(
          `${key}: expected one of ${desc.enumValues!.join(', ')}${desc.allowProviderSpec ? ' (or a \`docker:<host>\` spec)' : ''}, got "${raw}"`,
        );
      }
      return raw;
    case 'enum-list': {
      const unknown = enumListMembers(raw).filter((m) => !desc.enumValues!.includes(m));
      if (unknown.length > 0) {
        throw new UserConfigError(
          `${key}: unknown ${unknown.length === 1 ? 'value' : 'values'} ${unknown.join(', ')} — pick from: ${desc.enumValues!.join(', ')} (comma-separated)`,
        );
      }
      return raw;
    }
  }
}

/**
 * The error for a key that isn't in the registry — naming the new spelling when
 * the key was RENAMED rather than removed.
 *
 * Shared with `write.ts` so `agentbox config set box.claudeInstall npm` says the
 * same thing as loading a config file that contains it. A bare "unknown key"
 * there was the whole failure mode a rename is supposed to avoid: the user is
 * told the key doesn't exist, not where it went.
 */
export function unknownKeyError(key: string): UserConfigError {
  const renamedTo = RENAMED_KEYS.get(key);
  const removedWhy = REMOVED_KEYS.get(key);
  return new UserConfigError(
    renamedTo
      ? `${key} was renamed to ${renamedTo} — use ${renamedTo} instead`
      : removedWhy
        ? `${key} was removed: ${removedWhy}`
        : `unknown key "${key}"`,
  );
}

function lookupKeyOrThrow(key: string): KeyDescriptor {
  const renamedTo = RENAMED_KEYS.get(key);
  if (renamedTo) {
    throw new UserConfigError(`${key} was renamed to ${renamedTo} — use ${renamedTo} instead`);
  }
  if (REMOVED_KEYS.has(key)) throw unknownKeyError(key);
  const idx = key.indexOf('.');
  if (idx < 0) {
    throw new UserConfigError(`unknown key "${key}" (must be in branch.leaf form)`);
  }
  const branch = BRANCHES.get(key.slice(0, idx));
  if (!branch) {
    throw new UserConfigError(
      `unknown config section "${key.slice(0, idx)}" (known: ${[...BRANCHES.keys()].join(', ')})`,
    );
  }
  const desc = branch.leaves.get(key.slice(idx + 1));
  if (!desc) {
    throw new UserConfigError(
      `unknown key "${key}" (known in ${branch.name}: ${[...branch.leaves.keys()].join(', ')})`,
    );
  }
  return desc;
}
