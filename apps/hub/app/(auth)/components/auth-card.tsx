import type { ReactNode } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

/** The centered card every signed-out page (sign-in, two-step, invitation) sits in. */
export function AuthCard({ subtitle, children }: { subtitle: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6 max-sm:p-4">
      <Card className="w-full max-w-[400px]">
        <CardHeader>
          <CardTitle className="flex items-center gap-2.5 font-mono">
            <img src="/logo.svg" alt="" width={22} height={22} className="h-[22px] w-[22px]" />
            AgentBox hub
          </CardTitle>
          <CardDescription>{subtitle}</CardDescription>
        </CardHeader>
        <CardContent>{children}</CardContent>
      </Card>
    </div>
  );
}

/** `/invite/<id>` as a sign-in `returnUrl`: the invitation id, else null. */
export function inviteIdFromReturn(path: string): string | null {
  const m = /^\/invite\/([^/?#]+)$/.exec(path);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
}
