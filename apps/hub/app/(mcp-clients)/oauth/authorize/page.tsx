// /oauth/authorize: where an MCP client sends the browser to be approved
// (docs/plans/hub-mcp-access-plan.md, Phase 2). A gated page: a signed-out
// visitor goes through /signin and comes back here with the same query.
import { AuthCard } from '@/app/(auth)/components/auth-card';
import { AuthorizeConsent } from '../../components/authorize-consent';

export const dynamic = 'force-dynamic';

export default function AuthorizePage() {
  return (
    <AuthCard subtitle="Connect an MCP client">
      <AuthorizeConsent />
    </AuthCard>
  );
}
