/**
 * The hub bundle's externals, shared by `build-standalone.mjs` (what esbuild
 * leaves out) and `check-hub-externals.mjs` (proves a built image can resolve
 * them from where it runs the bundle).
 */

/**
 * Packages the bundle must NOT inline. They resolve at runtime from the installed
 * `@madarco/agentbox`'s own node_modules (the bundle ships none of its own), so
 * every entry here has to be a real dependency of apps/cli — see the guard below.
 */
export const EXTERNAL = [
  'next',
  'next/*',
  'pg',
  'pg-native',
  // The @agentbox/sandbox-* providers are private:true workspace packages
  // (never published to npm), so a fresh `npm i -g` install has no node_modules
  // to resolve them from — bundle them IN. Their heavy, npm-published SDKs stay
  // external (they're real deps of @madarco/agentbox) and are only pulled when a
  // cloud box lifecycle action fires (never on the docker/localhost path).
  '@daytona/sdk',
  '@vercel/sandbox',
  'e2b',
  // password-mode auth: lazy chunk, never loaded in localhost token mode.
  'better-auth',
  'better-auth/*',
  // Must resolve the same @better-auth/core as better-auth above: an inlined copy
  // would carry its own adapter context and miss the external one's.
  '@better-auth/passkey',
  'kysely',
  // better-auth's Drizzle adapter (external, above) imports drizzle-orm itself;
  // external here too so the auth DB handle and the adapter share one copy.
  'drizzle-orm',
  'drizzle-orm/*',
  // The native pty of the dashboard/login TUIs. The hub reaches it through an
  // agent's CLI module (agent-restart.ts -> loadAgentCliModule) but never calls
  // it; esbuild has no loader for its .node prebuild, so it must stay external.
  '@homebridge/node-pty-prebuilt-multiarch',
];

/** Externals that are deliberately not CLI dependencies (optional native peers). */
export const EXTERNAL_NOT_A_DEP = new Set(['pg-native', '@homebridge/node-pty-prebuilt-multiarch']);
