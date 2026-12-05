// Phase 11b's pages in the three shapes they come in: the viewer's own (the
// owner), a teammate's as a non-owner member sees it, and a hub without users,
// which must look exactly as before.
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Member, MemberProfile, WorkTask } from '@agentbox/hub-api';
import type { ShellIdentity } from '../app/(iam)/components/identity';
import type { Box, WorkspaceView } from '../lib/boxes/types';

let pathname = '/';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  useParams: () => ({ id: 'u-a' }),
  usePathname: () => pathname,
}));
vi.mock('@/lib/boxes/store', () => ({
  useStore: () => ({
    project: () => undefined,
    boxesFor: () => [],
    state: {
      approvals: [],
      boxes: [],
      projects: [],
      providers: [],
      user: { name: 'local', login: 'local' },
      authMode: 'token',
    },
  }),
}));

const { IdentityProvider } = await import('../app/(iam)/components/identity');
const { OwnerCard, RunningAsView, boxSubscriptions } =
  await import('../app/(boxes)/components/owner-card');
const memberPage = await import('../app/(user)/components/member-page');
const { MemberTasks } = await import('../app/(user)/components/member-tasks');
const { AppSidebar } = await import('../components/app-sidebar');
const { skillOwnership } = await import('../app/(skills)/components/skill-owner');
const { ownerSections } = await import('../app/(subscriptions)/lib/owner-sections');
const { subName } = await import('../app/(subscriptions)/components/subscription-meters');

const ADA = { id: 'u-a', name: 'Ada Lovelace' };
const BO = { id: 'u-b', name: 'Bo Diddley' };

const identity = (user: { id: string; name: string }, role: 'member' | 'admin' = 'member') =>
  ({
    kind: 'member',
    user: { ...user, email: `${user.id}@example.com` },
    role,
    organizations: [],
    setupRequired: false,
  }) satisfies ShellIdentity;

const as = (who: ShellIdentity | null, el: ReactElement) =>
  renderToStaticMarkup(<IdentityProvider identity={who}>{el}</IdentityProvider>);

const box = (over: Partial<Box> = {}): Box =>
  ({
    id: 'b1',
    projectId: 'p1',
    repo: 'app',
    branch: 'main',
    task: 'Fix the bug',
    agent: 'claude',
    status: 'running',
    createdAt: 1,
    lastActivity: 1,
    host: 'local · docker',
    provider: 'docker',
    commits: null,
    filesTouched: null,
    error: null,
    webUrl: null,
    vncUrl: null,
    name: 'b1',
    ...over,
  }) as Box;

const FULL = { attach: true, reassign: true, manage: true, push: true, destroy: true };
const adaBox = box({
  owner: ADA,
  createdBy: BO,
  access: FULL,
  subscriptions: { claude: 'claude/work' },
});
const adaBoxForBo = box({
  owner: ADA,
  access: { ...FULL, attach: false },
  subscriptions: { claude: 'claude/work' },
});

const PROFILE: MemberProfile = {
  user: { id: ADA.id, name: ADA.name, email: 'ada@acme.dev', image: null },
  role: 'admin',
  memberSince: '2026-12-01T00:00:00.000Z',
  gitIdentity: { name: 'Ada Lovelace', email: 'ada@acme.dev', source: 'owner-profile' },
  github: { configured: true, linked: true, login: 'ada-gh' },
};
const UNLINKED: MemberProfile = {
  ...PROFILE,
  gitIdentity: null,
  github: { configured: true, linked: false },
};

describe('Running as card', () => {
  it("shows the owner's subscription, commit identity and GitHub to the owner", () => {
    const html = as(
      identity(ADA),
      <RunningAsView box={adaBox} meId={ADA.id} profile={PROFILE} onAssign={() => {}} />,
    );
    expect(html).toContain('Running as');
    expect(html).toContain('Ada Lovelace (you)');
    expect(html).toContain('href="/members/u-a"');
    expect(html).toContain('claude work');
    expect(html).toContain('&lt;ada@acme.dev&gt;');
    expect(html).toContain('@ada-gh');
    expect(html).toContain('PRs open as you');
    expect(html).toContain('Created by');
  });

  it("shows a member the owner's context, who attaches, and an unlinked GitHub", () => {
    const html = as(
      identity(BO),
      <RunningAsView box={adaBoxForBo} meId={BO.id} profile={UNLINKED} onAssign={() => {}} />,
    );
    expect(html).toContain('Only Ada attaches to it.');
    expect(html).toContain('assign it to yourself first');
    expect(html).toContain(
      'Not set: a box created for Ada by someone else, or from the web, fails',
    );
    expect(html).toContain(
      'Boxes Ada creates from their own PC commit as that PC&#x27;s git config.',
    );
    expect(html).toContain('Not linked: PRs open as the App, naming Ada');
    expect(html).toContain('Assign');
  });

  it('says loading until the profile arrives, and never fails without one', () => {
    const html = as(identity(BO), <RunningAsView box={adaBoxForBo} meId={BO.id} profile={null} />);
    expect(html).toContain('Loading…');
    expect(html).not.toContain('Assign');
  });

  it('renders nothing on a hub without users', () => {
    expect(as(null, <OwnerCard box={box()} />)).toBe('');
  });

  it("names the owner's identity, never what this box commits as", () => {
    // The owner created this box from their own PC: it commits as that PC's
    // git config, which the hub does not record. The card must not claim the
    // box will fail, nor that it commits as the profile identity.
    const noProfile = as(
      identity(ADA),
      <RunningAsView box={adaBox} meId={ADA.id} profile={UNLINKED} />,
    );
    expect(noProfile).toContain('Git identity');
    expect(noProfile).not.toContain('Commits as');
    expect(noProfile).toContain('a box created for you by someone else, or from the web, fails');
    expect(noProfile).toContain(
      'Boxes you create from your own PC commit as that PC&#x27;s git config.',
    );
    expect(noProfile).not.toMatch(/new boxes for you fail/);
    const set = as(identity(ADA), <RunningAsView box={adaBox} meId={ADA.id} profile={PROFILE} />);
    expect(set).toContain('From your profile.');
    expect(set).toContain('own PC commit as that PC&#x27;s git config');
  });

  it('says unavailable, not "not set", when the identity could not be read', () => {
    const html = as(
      identity(BO),
      <RunningAsView
        box={adaBoxForBo}
        meId={BO.id}
        profile={{ ...UNLINKED, unavailable: ['gitIdentity'] }}
      />,
    );
    expect(html).toContain('Unavailable right now');
    expect(html).not.toContain('Not set');
  });

  it("lists each agent's subscription, from the accounts when the box sends no subscriptions", () => {
    expect(boxSubscriptions({ accounts: { codex: 'team', claude: 'default' } })).toEqual([
      ['claude', 'claude/default'],
      ['codex', 'codex/team'],
    ]);
    expect(boxSubscriptions({})).toEqual([]);
  });
});

const WS: WorkspaceView[] = [{ id: 'w1', name: 'acme' } as WorkspaceView];
const MEMBERS: Member[] = [ADA, BO].map((u) => ({
  id: `m-${u.id}`,
  userId: u.id,
  name: u.name,
  email: `${u.id}@example.com`,
  role: 'member',
  createdAt: '2026-12-01T00:00:00.000Z',
  teams: [],
  hasSecondFactor: false,
  isSelf: false,
  canManage: false,
}));
const task = (over: Partial<WorkTask>): WorkTask => ({
  id: 't1',
  workspaceId: 'w1',
  title: 'Retry failed webhooks',
  status: 'todo',
  order: 1,
  createdBy: 'human',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});
const TASKS: WorkTask[] = [
  task({ id: 't1', assigneeUserId: ADA.id, assignee: ADA, authorUserId: BO.id, author: BO }),
  task({
    id: 't2',
    title: 'Bump Astro',
    assigneeUserId: BO.id,
    assignee: BO,
    authorUserId: ADA.id,
    author: ADA,
  }),
];

const data = (over: Partial<Parameters<typeof memberPage.MemberPageView>[0]['data']> = {}) => ({
  profile: PROFILE,
  boxes: [adaBox],
  accounts: null,
  skills: { own: [], team: 2 },
  sessions: [],
  tasks: TASKS,
  workspaces: WS,
  members: MEMBERS,
  ...over,
});

describe('member page', () => {
  it('is "your profile" to its person, with their boxes and what a box for them gets', () => {
    const html = as(
      identity(ADA),
      <memberPage.MemberPageView userId={ADA.id} meId={ADA.id} data={data()} />,
    );
    expect(html).toContain('Your profile');
    expect(html).toContain('Edit my profile');
    expect(html).toContain('Start a box as me');
    expect(html).toContain('A box started as you gets');
    expect(html).toContain('Own skills, plus 2 team');
    expect(html).toContain('Fix the bug');
  });

  it("shows a teammate's page to a member, naming what the API does not list to them", () => {
    const html = as(
      identity(BO),
      <memberPage.MemberPageView userId={ADA.id} meId={BO.id} data={data({ accounts: [] })} />,
    );
    expect(html).toContain('>Member<');
    expect(html).not.toContain('Edit my profile');
    expect(html).toContain('Start a box as Ada');
    expect(html).toContain('No subscription of Ada&#x27;s is listed to you');
  });

  it('marks a removed person and offers no box for them', () => {
    const html = as(
      identity(BO),
      <memberPage.MemberPageView
        userId={ADA.id}
        meId={BO.id}
        data={data({
          profile: { ...PROFILE, role: null, deactivatedAt: '2026-12-02T00:00:00.000Z' },
        })}
      />,
    );
    expect(html).toContain('Removed member');
    expect(html).not.toContain('Start a box as');
  });

  it('says why a list failed instead of loading forever', () => {
    const html = as(
      identity(BO),
      <memberPage.MemberPageView
        userId={ADA.id}
        meId={BO.id}
        initialTab="sessions"
        data={data({
          sessions: null,
          loadErrors: { sessions: 'session history is not enabled on this hub' },
        })}
      />,
    );
    expect(html).toContain('Sessions are unavailable.');
    expect(html).toContain('session history is not enabled on this hub');
    expect(html).not.toContain('Loading…');
  });

  it('has no member pages on a hub without users', () => {
    expect(as(null, <memberPage.default />)).toContain('This hub has no user accounts');
  });
});

describe('member tasks', () => {
  it('names who added each task on the list, and whose list the ones added for others are on', () => {
    const html = as(
      identity(ADA, 'admin'),
      <MemberTasks
        userId={ADA.id}
        meId={ADA.id}
        name={ADA.name}
        tasks={TASKS}
        workspaces={WS}
        members={MEMBERS}
      />,
    );
    expect(html).toContain('On your list');
    expect(html).toContain('Retry failed webhooks');
    expect(html).toContain('from');
    expect(html).toContain('Added by you for others');
    expect(html).toContain('Bump Astro');
    expect(html).toContain('New task');
    expect(html).toMatch(/<button[^>]*title="Put this task on another person&#x27;s list"/);
  });

  it("lets a member add a task for a teammate, but moving one is an admin's", () => {
    const html = as(
      identity(BO),
      <MemberTasks
        userId={ADA.id}
        meId={BO.id}
        name={ADA.name}
        tasks={TASKS}
        workspaces={WS}
        members={MEMBERS}
      />,
    );
    expect(html).toContain('New task for Ada');
    expect(html).toContain('On Ada&#x27;s list');
    expect(html).not.toContain('title="Put this task on another person');
  });
});

describe('member tasks when workspaces fail to load', () => {
  it('disables New task and says why', () => {
    const html = as(
      identity(BO),
      <MemberTasks
        userId={ADA.id}
        meId={BO.id}
        name={ADA.name}
        tasks={TASKS}
        workspaces={null}
        members={MEMBERS}
        workspacesError="backend down"
      />,
    );
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*New task/);
    expect(html).toContain('cursor-not-allowed');
  });
});

describe('sidebar', () => {
  it('groups your pages under My profile on a hub with users', () => {
    pathname = '/members/u-a';
    const html = as(identity(ADA), <AppSidebar />);
    expect(html).toContain('My profile');
    expect(html).toContain('href="/members/u-a"');
    expect(html).toContain('href="/settings/subscriptions"');
    expect(html).toContain('href="/settings/security"');
  });

  it('keeps the one Settings group on a hub without users', () => {
    pathname = '/settings/subscriptions';
    const html = as(null, <AppSidebar />);
    expect(html).not.toContain('My profile');
    expect(html).toContain('href="/settings/subscriptions"');
    expect(html).toContain('href="/settings/devices"');
    expect(html).not.toContain('/members/');
  });
});

describe('ownership labels', () => {
  it('skills: yours, a teammate’s, the team’s, and the moves each viewer has', () => {
    const mine = skillOwnership({ owner: ADA }, ADA.id, false);
    expect(mine?.label).toBe('yours');
    expect(mine?.moves.map((m) => m.label)).toEqual(['Ask for team']);
    expect(
      skillOwnership({ owner: ADA, teamRequest: { at: 'x' } }, ADA.id, false)?.moves.map(
        (m) => m.label,
      ),
    ).toEqual(['Withdraw request']);
    expect(skillOwnership({ owner: ADA }, BO.id, false)).toMatchObject({
      label: "Ada's",
      moves: [],
    });
    expect(
      skillOwnership({ owner: ADA, teamRequest: { at: 'x' } }, BO.id, true)?.moves.map(
        (m) => m.label,
      ),
    ).toEqual(['Move to team', 'Decline']);
    expect(skillOwnership({}, BO.id, true)?.label).toBe('team');
    expect(skillOwnership({ owner: ADA }, undefined, true)).toBeNull();
  });

  it("subscriptions: the viewer's own first, one untitled list without owners", () => {
    const rows = [{ owner: BO }, { owner: ADA }, { owner: BO }];
    const s = ownerSections(rows, ADA.id);
    expect(s.map((x) => [x.title, x.accounts.length])).toEqual([
      ['Yours', 1],
      ["Bo Diddley's", 2],
    ]);
    expect(ownerSections([{}, {}], undefined)).toEqual([
      { title: null, ownerId: null, accounts: [{}, {}] },
    ]);
    const base = { agent: 'claude', kind: 'login' as const, hasSecret: true, boxes: [] };
    expect(subName({ ...base, id: 'p1', personalDefault: true, owner: BO }, ADA.id)).toBe(
      "Bo's default",
    );
    expect(subName({ ...base, id: 'p2', personalDefault: true, owner: ADA }, ADA.id)).toBe(
      'Your default',
    );
    expect(subName({ ...base, id: 'work_2', name: 'work' })).toBe('work');
    expect(subName({ ...base, id: 'default' })).toBe('Default login');
  });
});
