// Two strings people read: the create modal's no-agent note (a provider whose
// boxes have a desktop points at the screen) and the Subscriptions badge for an
// account whose auth state is `revoked` (shown as Expired).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  useParams: () => ({}),
  usePathname: () => '/',
}));
vi.mock('@/lib/boxes/store', () => ({
  useStore: () => ({ project: () => undefined, state: { approvals: [], boxes: [] } }),
}));

const { NoAgentNote } = await import('../app/(boxes)/components/create-box-modal');
const { SubscriptionCard } = await import('../app/(subscriptions)/components/subscriptions-page');

const text = (html: string) => html.replace(/<[^>]+>/g, '');

describe('no-agent create note', () => {
  it('points a desktop provider at the screen', () => {
    const t = text(renderToStaticMarkup(<NoAgentNote screen />));
    expect(t).toContain('open its screen with Show Screen or agentbox screen');
    expect(t).toContain('terminal (agentbox shell)');
    expect(t).not.toContain('SSH');
  });

  it('keeps the SSH line for the rest', () => {
    const t = text(renderToStaticMarkup(<NoAgentNote screen={false} />));
    expect(t).toContain('attach later from a terminal or SSH (agentbox shell)');
    expect(t).not.toContain('screen');
  });
});

describe('subscription auth badge', () => {
  const card = (state: 'ok' | 'revoked') =>
    text(
      renderToStaticMarkup(
        <SubscriptionCard
          account={
            {
              agent: 'claude',
              id: 'work',
              kind: 'login',
              hasSecret: true,
              boxes: [],
              auth: { state, box: 'web' },
            } as never
          }
          weekTokens={undefined}
          weekLoaded
          busy={false}
          confirming={false}
          boxHref={() => undefined}
          onRenew={() => {}}
          onMakeDefault={undefined}
          onAskRemove={undefined}
          onKeep={() => {}}
          onRemove={() => {}}
        />,
      ),
    );

  it('labels a revoked login Expired', () => {
    const t = card('revoked');
    expect(t).toContain('Expired');
    expect(t).not.toContain('Revoked');
  });

  it('shows no badge for an ok login', () => {
    expect(card('ok')).not.toContain('Expired');
  });
});
