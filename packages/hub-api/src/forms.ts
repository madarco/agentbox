// The field rules the hub's web forms share with the contract. The contract's
// inputs are built from these same schemas, so a form refuses exactly what the
// procedure would, with the same words.
//
// A separate entry (`@agentbox/hub-api/forms`) on `zod/mini`: the package's main
// entry builds every procedure as it loads, so one value imported from it costs a
// page the whole contract and all of zod (about 480 KB). Nothing here may
// import another file of this package.
import * as z from 'zod/mini';

const NAME = 'name must be a non-empty string of at most 64 characters';
/** A person's, team's or organization's name. */
export const nameInput = z
  .string({ error: NAME })
  .check(z.trim(), z.minLength(1, NAME), z.maxLength(64, NAME));

export const emailInput = z.email({ error: 'email must be an email address' });

const PASSWORD = 'password must be 8 to 128 characters';
export const newPasswordInput = z
  .string({ error: PASSWORD })
  .check(z.minLength(8, PASSWORD), z.maxLength(128, PASSWORD));

const CURRENT_PASSWORD = 'password must be your current password';
export const currentPasswordInput = z
  .string({ error: CURRENT_PASSWORD })
  .check(z.minLength(1, CURRENT_PASSWORD));

const CODE = 'code must be the 6-digit code from your authenticator app';
export const totpCodeInput = z.pipe(
  z.pipe(
    z.string({ error: CODE }),
    z.transform((v: string) => v.replace(/\s+/g, '')),
  ),
  z.string({ error: CODE }).check(z.regex(/^\d{6}$/, CODE)),
);

/** Mirrors isValidAlias in @agentbox/sandbox-remote-docker. */
export const HOST_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_ALIAS = 'alias must be a plain name (letters, digits, ., _, -; no @, :, /)';
export const hostAliasInput = z
  .string({ error: HOST_ALIAS })
  .check(z.regex(HOST_ALIAS_RE, HOST_ALIAS));

const HOST_SSH = 'ssh is required (an ~/.ssh/config alias or [user@]host[:port])';
export const hostSshInput = z
  .string({ error: HOST_SSH })
  .check(z.refine((s) => s.trim().length > 0, HOST_SSH));

// The committer identity.
const GIT_NAME = 'git name must be at most 256 characters';
export const gitNameInput = z.string({ error: GIT_NAME }).check(z.maxLength(256, GIT_NAME));
const GIT_EMAIL = 'git email must be at most 256 characters';
export const gitEmailInput = z.string({ error: GIT_EMAIL }).check(z.maxLength(256, GIT_EMAIL));

const BODY_JSON = 'body must be valid JSON';
export const BODY_OBJECT = 'body must be a JSON object';
/** A body a route reads with `req.json()`: absent or unparseable, or not an object. */
export const jsonObjectBody = {
  error: (iss: { input?: unknown }) => (iss.input === undefined ? BODY_JSON : BODY_OBJECT),
};

/** Provider-specific credential fields; each provider's setter checks its own. */
export const credentialFieldsInput = z
  .record(
    z.string(),
    z.string({ error: (iss) => `field ${String(iss.path?.at(-1))} must be a string` }),
    jsonObjectBody,
  )
  .check(z.refine((r) => Object.keys(r).length > 0, 'at least one credential field is required'));

const LABEL = 'label must be a non-empty string';
export const deviceLabelInput = z
  .string({ error: LABEL })
  .check(z.refine((s) => s.trim().length > 0, LABEL));

const USER_CODE = 'body must be {userCode}';
export const deviceUserCodeInput = z.string({ error: USER_CODE }).check(z.minLength(1, USER_CODE));

const SHARE_NAME =
  "name must be 1-39 characters: letters, digits, single spaces and . _ ' -, starting with a letter or digit";
/** The name a usage share shows. */
export const shareNameInput = z
  .string({ error: SHARE_NAME })
  .check(
    z.regex(
      /^(?!.* {2})[\p{Script=Latin}0-9](?:[\p{Script=Latin}0-9 ._'-]{0,37}[\p{Script=Latin}0-9.])?$/u,
      SHARE_NAME,
    ),
  );

const DISPLAY_NAME = 'displayName too long (max 60 chars)';
/** A box's label; empty clears it. */
export const boxDisplayNameInput = z
  .string({ error: DISPLAY_NAME })
  .check(z.maxLength(60, DISPLAY_NAME));

/** One path segment: letters, digits, `.`, `_`, `-`; no leading dot; max 100 chars. */
export const PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const PROJECT_NAME_MESSAGE =
  'name must be a single folder name (letters, digits, . _ -; no leading dot, no slashes)';
export const projectNameInput = z
  .string({ error: PROJECT_NAME_MESSAGE })
  .check(z.regex(PROJECT_NAME_RE, PROJECT_NAME_MESSAGE));

/** Why `value` is refused (the first issue's message), or null when it is fine. */
export function formProblem(schema: z.ZodMiniType, value: unknown): string | null {
  const r = schema.safeParse(value);
  return r.success ? null : (r.error.issues[0]?.message ?? 'invalid value');
}

/** The parsed value, or an error carrying what `formProblem` says. */
export function parseForm<T extends z.ZodMiniType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new Error(r.error.issues[0]?.message ?? 'invalid value');
  return r.data;
}
