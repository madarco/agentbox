'use client';

import { createAuthClient } from 'better-auth/react';
import { twoFactorClient } from 'better-auth/client/plugins';
import { passkeyClient } from '@better-auth/passkey/client';

// baseURL undefined → the client uses the current window origin, which is the
// same host that serves the hub (localhost/hetzner/vercel), so no config needed.
const authClient = createAuthClient({
  baseURL: undefined,
  plugins: [twoFactorClient(), passkeyClient()],
});

export const { signIn, signOut, useSession, twoFactor, passkey, changePassword } = authClient;
