'use client';

// A person's profile (`GET /users/{id}/profile`), for the Running as card and
// the member page. Nothing is fetched without an id: a hub without users names
// no owner, so neither page asks.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { MemberProfile } from '@agentbox/hub-api';
import { hubRpc } from '@/lib/orpc-client';
import { errorMessage } from '@/app/(iam)/components/ui';

export interface ProfileState {
  profile: MemberProfile | null;
  error: string | null;
  reload: () => Promise<void>;
}

export function useMemberProfile(userId: string | undefined): ProfileState {
  const [profile, setProfile] = useState<MemberProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the answer for the person shown now may land: a slow answer for the
  // previous one must not paint their profile under this one's URL.
  const current = useRef(userId);
  const reload = useCallback(async () => {
    if (!userId) return;
    try {
      const next = await hubRpc.user.profile({ id: userId });
      if (current.current !== userId) return;
      setProfile(next);
      setError(null);
    } catch (e) {
      if (current.current !== userId) return;
      setError(errorMessage(e));
    }
  }, [userId]);
  useEffect(() => {
    current.current = userId;
    setProfile(null);
    setError(null);
    void reload();
  }, [userId, reload]);
  return { profile, error, reload };
}

/** `/members/<id>`: a person's page. */
export function memberHref(userId: string): string {
  return `/members/${encodeURIComponent(userId)}`;
}
