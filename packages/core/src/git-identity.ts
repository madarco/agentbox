/**
 * The committer identity a new box gets, when the machine building it is not
 * the user's (a remote hub). Pure data + validation so the CLI that sends it,
 * the hub that validates it and the provider that writes it share one rule.
 */

export interface GitIdentity {
  name: string;
  email: string;
}

/**
 * Where a create's identity came from: the requesting PC's effective
 * `git config` (`request`), or the hub's `git.identity*` setting for creates
 * with no PC behind them (`hub-default`).
 */
export type GitIdentitySource = 'request' | 'hub-default' | 'owner-profile' | 'owner-github';

export interface ResolvedGitIdentity extends GitIdentity {
  source: GitIdentitySource;
}

export const GIT_IDENTITY_MAX_LENGTH = 256;

/** The generic identity a box gets when nothing else resolves, so commits never fail. */
export const GIT_IDENTITY_FALLBACK: GitIdentity = {
  name: 'agentbox',
  email: 'agentbox@users.noreply.github.com',
};

/**
 * Why `value` cannot be a `user.name` / `user.email`, or null when it can. The
 * value lands in `git config` inside the box, so a newline or other control
 * character is refused outright rather than escaped.
 */
export function gitIdentityFieldProblem(value: unknown, field: string): string | null {
  if (typeof value !== 'string') return `${field} must be a string`;
  if (value.trim().length === 0) return `${field} must not be empty`;
  if (value.length > GIT_IDENTITY_MAX_LENGTH) {
    return `${field} is too long (max ${String(GIT_IDENTITY_MAX_LENGTH)} characters)`;
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return `${field} must not contain newlines or control characters`;
  }
  return null;
}

/** Parse `{ name, email }`; `error` names the first bad field. */
export function parseGitIdentity(
  value: unknown,
  field = 'gitIdentity',
): { ok: true; value: GitIdentity } | { ok: false; error: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: `${field} must be an object of { name, email }` };
  }
  const v = value as Record<string, unknown>;
  const problem =
    gitIdentityFieldProblem(v.name, `${field}.name`) ??
    gitIdentityFieldProblem(v.email, `${field}.email`);
  if (problem) return { ok: false, error: problem };
  return {
    ok: true,
    value: { name: (v.name as string).trim(), email: (v.email as string).trim() },
  };
}

/**
 * The identity a hub-built box is created with: the requester's first, then
 * the hub's default. Undefined leaves the provider to its own fallbacks (the
 * building machine's `git config`, then the generic agentbox identity).
 */
export function resolveCreateGitIdentity(
  request: GitIdentity | undefined,
  hubDefault: GitIdentity | undefined,
): ResolvedGitIdentity | undefined {
  if (request) return { name: request.name, email: request.email, source: 'request' };
  if (hubDefault) return { name: hubDefault.name, email: hubDefault.email, source: 'hub-default' };
  return undefined;
}

/** What the hub knows about a box owner, for their commit identity. */
export interface OwnerGitFacts {
  /** The person's own `git.name`/`git.email` from their profile, both set. */
  profile?: GitIdentity;
  /** Their hub display name. */
  name?: string;
  /** The id-form noreply address of their linked GitHub account. */
  noreply?: string;
}

export type OwnerGitIdentityResult =
  | { ok: true; identity: ResolvedGitIdentity }
  | { ok: false; error: string };

/**
 * The identity a box with an owner commits as, on a hub with users. Author and
 * committer are both the owner: the request's identity only when the person
 * asking IS the owner, then the owner's profile, then their name with the
 * GitHub noreply address. Never the hub default, the hub machine's git config
 * or the generic fallback: nothing resolving fails the create, naming the owner.
 */
export function resolveOwnerGitIdentity(input: {
  ownerUserId: string;
  /** Who asked; the request identity counts only when this is the owner. */
  createdByUserId?: string;
  request?: GitIdentity;
  owner: OwnerGitFacts;
  /** How the error names the owner. */
  ownerLabel?: string;
}): OwnerGitIdentityResult {
  const { owner } = input;
  if (input.request && input.createdByUserId === input.ownerUserId) {
    return { ok: true, identity: { ...input.request, source: 'request' } };
  }
  if (owner.profile) return { ok: true, identity: { ...owner.profile, source: 'owner-profile' } };
  const name = owner.name?.trim();
  if (name && owner.noreply && !gitIdentityFieldProblem(name, 'name')) {
    return { ok: true, identity: { name, email: owner.noreply, source: 'owner-github' } };
  }
  const who = input.ownerLabel ?? input.ownerUserId;
  return {
    ok: false,
    error:
      `no git identity for ${who}, the box's owner: set git.name and git.email on their profile, ` +
      'or link their GitHub account (profile page, GitHub)',
  };
}

/** How the create log names where a box's identity came from. */
export function gitIdentitySourceLabel(source: GitIdentitySource | 'host' | 'fallback'): string {
  switch (source) {
    case 'owner-profile':
      return "the box owner's profile (git.name / git.email)";
    case 'owner-github':
      return "the box owner's name and GitHub noreply address";
    case 'request':
      return 'the requesting machine';
    case 'hub-default':
      return 'the hub default (git.identity.name / git.identity.email)';
    case 'host':
      return "this machine's git config";
    case 'fallback':
      return 'the agentbox fallback';
  }
}
