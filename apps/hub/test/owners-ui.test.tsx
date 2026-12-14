// The web's owner UI with the three shapes a box can come in: the viewer's
// own (owner), someone else's (a non-owner member), and an older hub's or a
// hub without users (no `owner`, no `access`), which must render as before.
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ShellIdentity } from '../app/(iam)/components/identity';
import type { Approval, Box } from '../lib/boxes/types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  useParams: () => ({}),
  usePathname: () => '/',
}));
vi.mock('@/lib/boxes/store', () => ({
  useStore: () => ({ project: () => undefined, state: { approvals: [], boxes: [] } }),
}));

const { IdentityProvider } = await import('../app/(iam)/components/identity');
const { BoxTable } = await import('../app/(boxes)/components/box-table');
const { BoxActions } = await import('../app/(boxes)/components/box-actions');
const { OwnerCard } = await import('../app/(boxes)/components/owner-card');
const { ApprovalTable } = await import('../app/(approvals)/components/approvals-page');
const view = await import('../app/(boxes)/lib/owner-view');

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
/** Ada's box, as Ada sees it. */
const own = box({ owner: ADA, createdBy: BO, access: FULL });
/** Ada's box, as Bo (a member) sees it. */
const theirs = box({ owner: ADA, access: { ...FULL, attach: false } });
/** Any box from a hub without users, or from before owners. */
const old = box();

const as = (who: ShellIdentity | null, el: ReactElement) =>
  renderToStaticMarkup(<IdentityProvider identity={who}>{el}</IdentityProvider>);

describe('owner-view rules', () => {
  it('scopes Mine to the viewer, Team to everyone; a box with no owner is Team only', () => {
    expect(view.inScope(own, 'mine', ADA.id)).toBe(true);
    expect(view.inScope(own, 'mine', BO.id)).toBe(false);
    expect(view.inScope(old, 'mine', ADA.id)).toBe(false);
    expect(view.inScope(old, 'team', ADA.id)).toBe(true);
    expect(view.hubNamesOwners([old])).toBe(false);
    expect(view.hubNamesOwners([old, theirs])).toBe(true);
  });

  it('lets the owner do everything, handing the box over included', () => {
    const c = view.boxControls(own, undefined, ADA.id);
    expect(c.attach).toEqual({ show: true });
    expect(c.manage).toEqual({ show: true });
    expect(c.assign.show).toBe(true);
  });

  it("lets a member work on someone else's box, not attach, and reassign it", () => {
    const c = view.boxControls(theirs, undefined);
    expect(c.manage).toEqual({ show: true });
    expect(c.destroy).toEqual({ show: true });
    expect(c.attach.disabledReason).toBe(
      'Assigned to Ada: reassign it to yourself to open a terminal',
    );
    expect(c.assign.show).toBe(true);
  });

  it('falls back to the page role check when the hub says nothing', () => {
    expect(view.boxControls(old, undefined)).toEqual({
      manage: { show: true },
      push: { show: true },
      destroy: { show: true },
      attach: { show: true },
      assign: { show: false },
    });
    const denied = view.boxControls(old, 'Needs the Admin role');
    expect([denied.manage.show, denied.destroy.show, denied.assign.show]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('lets a role refusal (a second factor owed) win over access', () => {
    expect(view.boxControls(theirs, 'Needs two-step sign-in set up first').manage.show).toBe(false);
    expect(view.controlDenied(theirs, 'push', 'Needs two-step sign-in set up first')).toBe(
      'Needs two-step sign-in set up first',
    );
    expect(view.controlDenied(theirs, 'push', undefined)).toBeUndefined();
    expect(
      view.controlDenied({ ...theirs, access: { ...FULL, push: false } }, 'push', undefined),
    ).toBe('Not available to you on this box');
  });

  it("splits approvals into the viewer's own, teammates', and nobody's, or keeps one list", () => {
    const a = (id: string, mine?: boolean) => ({ id, mine });
    expect(view.approvalGroups([a('1', true), a('2', false), a('3')])).toEqual({
      mine: [a('1', true)],
      teammates: [a('2', false)],
      unowned: [a('3')],
      split: true,
    });
    expect(view.approvalGroups([a('1'), a('2')])).toEqual({
      mine: [a('1'), a('2')],
      teammates: [],
      unowned: [],
      split: false,
    });
  });

  it("says a reassign is running on the viewer's own box, not that it is someone else's", () => {
    const moving = { ...own, access: { ...FULL, attach: false } };
    expect(view.boxControls(moving, undefined, ADA.id).attach.disabledReason).toBe(
      'A reassign is moving this box: try again in a moment',
    );
  });
});

describe('BoxTable', () => {
  it('names owners in the Owner column, "you" for the viewer', () => {
    const html = as(
      identity(BO),
      <BoxTable boxes={[theirs, { ...own, id: 'b2', owner: BO }]} showOwner />,
    );
    expect(html).toContain('>Owner<');
    expect(html).toContain('>Ada<');
    expect(html).toContain('>you<');
  });

  it('has no Owner column on a hub without users', () => {
    const html = as(null, <BoxTable boxes={[old]} />);
    expect(html).not.toContain('Owner');
  });
});

describe('BoxActions on the box page', () => {
  const buttons = (html: string) => ['Pause', 'Stop'].filter((b) => html.includes(`${b}</button>`));

  it("shows the lifecycle buttons to the owner and to a member on someone else's box", () => {
    expect(buttons(as(identity(ADA), <BoxActions box={own} size="lg" />))).toEqual([
      'Pause',
      'Stop',
    ]);
    expect(buttons(as(identity(BO), <BoxActions box={theirs} size="lg" />))).toEqual([
      'Pause',
      'Stop',
    ]);
  });

  it('hides them where the hub says no, and where an old hub leaves the role to decide', () => {
    const noManage = { ...theirs, access: { ...theirs.access!, manage: false } };
    expect(buttons(as(identity(BO), <BoxActions box={noManage} size="lg" />))).toEqual([]);
    // An old hub (no access), as a hub without users: the buttons, as before.
    expect(buttons(as(null, <BoxActions box={old} size="lg" />))).toEqual(['Pause', 'Stop']);
  });
});

describe('OwnerCard', () => {
  it('says the viewer attaches to their own box, and offers no Assign', () => {
    const html = as(identity(ADA), <OwnerCard box={own} />);
    expect(html).toContain('Ada Lovelace (you)');
    expect(html).toContain('You attach to it.');
    expect(html).toContain('Created by');
    // The owner may hand the box to someone else.
    expect(html).toContain('Assign');
  });

  it("tells a member who attaches to someone else's box and how to take it", () => {
    const html = as(identity(BO), <OwnerCard box={theirs} />);
    expect(html).toContain('Only Ada attaches to it.');
    expect(html).toContain('assign it to yourself first');
    expect(html).toContain('Assign');
  });

  it('renders nothing for an old hub', () => {
    expect(as(identity(ADA), <OwnerCard box={old} />)).toBe('');
  });
});

describe('ApprovalTable', () => {
  const approval = (over: Partial<Approval>): Approval => ({
    id: 'p1',
    boxId: 'b1',
    message: 'git push',
    defaultAnswer: 'n',
    createdAt: 1,
    ...over,
  });
  const getBox = () => theirs;

  it("labels a teammate's approval by whose box it is", () => {
    const html = as(
      identity(BO),
      <ApprovalTable
        approvals={[approval({ owner: ADA, mine: false })]}
        getBox={getBox}
        meId={BO.id}
      />,
    );
    expect(html).toContain('Answering for Ada');
    expect(html).toContain('Approve');
  });

  it("adds nothing to the viewer's own, or to an old hub's", () => {
    for (const a of [approval({ owner: BO, mine: true }), approval({})]) {
      const html = as(identity(BO), <ApprovalTable approvals={[a]} getBox={getBox} meId={BO.id} />);
      expect(html).not.toContain('Answering for');
      expect(html).not.toContain('s box');
    }
  });
});
