'use client';

// A person's page: who they are, what a box started as them gets (their
// subscriptions, skills, sessions, commit identity and GitHub link), and their
// boxes, sessions and tasks. Any member opens anyone's (every member sees
// everything); the hub's answers decide what is listed.

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type {
  HistorySession,
  Member,
  MemberProfile,
  SkillSummary,
  WorkTask,
} from '@agentbox/hub-api';
import { BoxTable } from '@/app/(boxes)/components/box-table';
import { CreateBoxButton } from '@/app/(boxes)/components/create-box-modal';
import { firstName } from '@/app/(boxes)/lib/owner-view';
import { loginOf, useIdentity } from '@/app/(iam)/components/identity';
import { errorMessage, RoleBadge } from '@/app/(iam)/components/ui';
import { useAccounts, type Account } from '@/app/(subscriptions)/lib/accounts-client';
import { subscriptionText } from '@/lib/subscriptions';
import { Ago } from '@/components/ago';
import { EmptyBox } from '@/components/empty-box';
import { Icons, type Icon } from '@/components/icons';
import { PixelAvatar } from '@/components/pixel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Tabs } from '@/components/ui/tabs';
import { useStore } from '@/lib/boxes/store';
import type { Box, WorkspaceView } from '@/lib/boxes/types';
import { hubRpc } from '@/lib/orpc-client';
import { CommitsAs, GitHubAs } from './profile-facts';
import { MemberTasks } from './member-tasks';
import { useMemberProfile } from './use-profile';

type Tab = 'boxes' | 'sessions' | 'tasks';

const SESSION_LIMIT = 200;

/** What the page lists, each null until it loads (and on a failed load). */
export interface MemberPageData {
  profile: MemberProfile | null;
  profileError?: string | null;
  boxes: Box[];
  /** Subscriptions the hub listed to the viewer that are this person's. */
  accounts: Account[] | null;
  skills: { own: SkillSummary[]; team: number } | null;
  sessions: HistorySession[] | null;
  tasks: WorkTask[] | null;
  tasksError?: string | null;
  /** Why a side list failed to load (history disabled, a backend down). */
  loadErrors?: { skills?: string; sessions?: string; workspaces?: string; members?: string };
  workspaces: WorkspaceView[] | null;
  members: Member[] | null;
}

export default function MemberPage() {
  const params = useParams<{ id: string }>();
  const userId = decodeURIComponent(params.id ?? '');
  const identity = useIdentity();
  const { state } = useStore();
  const { profile, error } = useMemberProfile(identity ? userId : undefined);
  const { accounts } = useAccounts();
  const [skills, setSkills] = useState<MemberPageData['skills']>(null);
  const [sessions, setSessions] = useState<HistorySession[] | null>(null);
  const [tasks, setTasks] = useState<WorkTask[] | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceView[] | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Why a side list did not load, so its tab says so instead of loading forever.
  const [failed, setFailed] = useState<NonNullable<MemberPageData['loadErrors']>>({});

  const loadTasks = useCallback(async () => {
    try {
      const res = await hubRpc.tasks.list({ query: {} });
      setTasks(res.tasks);
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    if (!identity || !userId) return;
    let live = true;
    setFailed({});
    const quiet = <T,>(
      key: keyof NonNullable<MemberPageData['loadErrors']>,
      p: Promise<T>,
      set: (v: T) => void,
    ) =>
      p
        .then((v) => live && set(v))
        .catch((e: unknown) => {
          if (live) setFailed((f) => ({ ...f, [key]: errorMessage(e) }));
        });
    quiet('skills', hubRpc.skills.list(), (l) =>
      setSkills({
        own: l.skills.filter((s) => s.owner?.id === userId),
        team: l.skills.filter((s) => !s.owner).length,
      }),
    );
    quiet(
      'sessions',
      hubRpc.history.sessions({ user: userId, limit: String(SESSION_LIMIT) }),
      (r) => setSessions(r.sessions),
    );
    quiet('workspaces', hubRpc.workspaces.list({}), (r) =>
      setWorkspaces(r.workspaces as WorkspaceView[]),
    );
    quiet('members', hubRpc.iam.members(), (r) => setMembers(r.members));
    void loadTasks();
    return () => {
      live = false;
    };
  }, [identity, userId, loadTasks]);

  if (!identity) {
    return (
      <Page>
        <EmptyBox>This hub has no user accounts: it has no member pages.</EmptyBox>
      </Page>
    );
  }
  return (
    <MemberPageView
      userId={userId}
      meId={identity.user.id}
      data={{
        profile,
        profileError: error,
        tasksError: loadError,
        loadErrors: failed,
        boxes: state.boxes.filter((b) => b.owner?.id === userId && !b.id.startsWith('job:')),
        accounts: accounts ? accounts.filter((a) => a.owner?.id === userId) : null,
        skills,
        sessions,
        tasks,
        workspaces,
        members,
      }}
      onTasksChanged={loadTasks}
    />
  );
}

function Page({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-[1180px] px-8 pb-16 pt-8 max-sm:px-4">{children}</div>
  );
}

function Tile({
  icon: IconComp,
  label,
  value,
  href,
  title,
}: {
  icon: Icon;
  label: string;
  value: ReactNode;
  href?: string;
  title?: string;
}) {
  const body = (
    <>
      <IconComp className="size-4 text-[var(--green-ink)]" />
      <div className="mt-2 text-xl font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </>
  );
  return href ? (
    <Link
      href={href}
      title={title}
      className="rounded-lg border border-border bg-card/80 p-3 transition-colors hover:border-ring"
    >
      {body}
    </Link>
  ) : (
    <div title={title} className="rounded-lg border border-border bg-card/80 p-3">
      {body}
    </div>
  );
}

/** The page from data, so its tests render it without a hub. */
export function MemberPageView({
  userId,
  meId,
  data,
  initialTab = 'boxes',
  onTasksChanged,
}: {
  userId: string;
  meId: string;
  data: MemberPageData;
  initialTab?: Tab;
  onTasksChanged?: () => Promise<void> | void;
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const router = useRouter();
  const { state } = useStore();
  const { profile } = data;
  if (!profile) {
    return (
      <Page>
        {data.profileError ? (
          <EmptyBox>
            <div>Couldn’t load this member.</div>
            <div className="mt-1.5 font-mono text-xs text-red-400">{data.profileError}</div>
          </EmptyBox>
        ) : (
          <div className="text-sm text-muted-foreground">Loading…</div>
        )}
      </Page>
    );
  }
  const me = userId === meId;
  const name = profile.user.name || profile.user.email;
  const first = me ? 'you' : firstName(name);
  const removed = profile.role === null;
  const running = data.boxes.filter((b) => b.status === 'running').length;
  const tasksFor = (data.tasks ?? []).filter((t) => t.assigneeUserId === userId);
  const openTasks = tasksFor.filter((t) => t.status !== 'done').length;
  const subsByAgent = new Map<string, number>();
  for (const a of data.accounts ?? [])
    subsByAgent.set(a.agent, (subsByAgent.get(a.agent) ?? 0) + 1);

  return (
    <Page>
      <div className="flex flex-wrap items-start gap-4">
        <PixelAvatar login={loginOf(profile.user.email)} name={name} size={52} />
        <div className="min-w-0">
          <div className="eyebrow">
            {me ? 'Your profile' : removed ? 'Removed member' : 'Member'}
          </div>
          <h1 className="mt-1 flex flex-wrap items-center gap-2.5 text-[26px] font-semibold leading-tight tracking-[-0.025em]">
            {name}
            {profile.role ? <RoleBadge role={profile.role} /> : null}
          </h1>
          <div className="mt-1 font-mono text-[12.5px] text-muted-foreground">
            {profile.user.email}
            {profile.deactivatedAt
              ? ` · removed ${new Date(profile.deactivatedAt).toLocaleDateString()}`
              : profile.memberSince
                ? ` · member since ${new Date(profile.memberSince).toLocaleDateString()}`
                : ''}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          {me ? (
            <Button variant="outline" onClick={() => router.push('/settings/profile')}>
              <Icons.settings />
              Edit my profile
            </Button>
          ) : null}
          {removed ? null : (
            <CreateBoxButton
              projects={state.projects}
              runFor={userId}
              label={me ? 'Start a box as me' : `Start a box as ${first}`}
            />
          )}
        </div>
      </div>

      <Card className="mt-6 overflow-hidden border-[var(--green-line)]">
        <div
          className="p-5"
          style={{ background: 'linear-gradient(180deg, var(--green-soft), transparent 85%)' }}
        >
          <div className="eyebrow !text-[var(--green-ink)]">
            A box started as {me ? 'you' : first} gets
          </div>
          <div className="mt-3 grid grid-cols-4 gap-3 max-lg:grid-cols-2">
            <Tile
              icon={Icons.key}
              label={data.accounts && data.accounts.length === 1 ? 'Subscription' : 'Subscriptions'}
              value={data.accounts ? data.accounts.length : '—'}
              href={me ? '/settings/subscriptions' : undefined}
              title={
                data.accounts
                  ? [...subsByAgent].map(([a, n]) => `${a}: ${String(n)}`).join(', ') ||
                    'No subscriptions yet'
                  : undefined
              }
            />
            <Tile
              icon={Icons.book}
              label={`Own skills, plus ${String(data.skills?.team ?? 0)} team`}
              value={data.skills ? data.skills.own.length : '—'}
              title={data.loadErrors?.skills}
              href="/settings/skills"
            />
            <Tile
              icon={Icons.clock}
              title={data.loadErrors?.sessions}
              label="Past sessions"
              value={
                data.sessions
                  ? data.sessions.length >= SESSION_LIMIT
                    ? `${String(SESSION_LIMIT)}+`
                    : data.sessions.length
                  : '—'
              }
            />
            <Tile icon={Icons.list} label="Open tasks" value={data.tasks ? openTasks : '—'} />
          </div>
          <div className="mt-3 grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
            <span className="text-muted-foreground">Git identity</span>
            <CommitsAs profile={profile} who={first} />
            <span className="text-muted-foreground">GitHub</span>
            <GitHubAs profile={profile} who={first} />
          </div>
          {data.accounts && data.accounts.length === 0 && !me ? (
            <p className="mt-3 text-[12.5px] text-muted-foreground">
              No subscription of {first}&apos;s is listed to you: a person sees their own, an admin
              everyone&apos;s.
            </p>
          ) : null}
          <p className="mt-3 max-w-[72ch] text-[12.5px] text-muted-foreground">
            {me
              ? "A box for you signs in with your subscription, gets your skills and the team's, and its commits and pull requests carry your name, whoever started it."
              : `A box for ${first} signs in with their subscription, gets their skills and the team's, and its commits and pull requests carry their name, whoever started it.`}
          </p>
        </div>
      </Card>

      <Tabs<Tab>
        className="mt-6"
        value={tab}
        onChange={setTab}
        label="Member sections"
        items={[
          { id: 'boxes', label: 'Boxes', icon: Icons.box, count: data.boxes.length },
          {
            id: 'sessions',
            label: 'Sessions',
            icon: Icons.clock,
            ...(data.sessions ? { count: data.sessions.length } : {}),
          },
          {
            id: 'tasks',
            label: 'Tasks',
            icon: Icons.list,
            ...(data.tasks ? { count: openTasks } : {}),
          },
        ]}
      />

      {tab === 'boxes' ? (
        <div className="mt-4">
          {data.boxes.length ? (
            <>
              <div className="mb-2 text-[12.5px] text-muted-foreground">
                {running} running of {data.boxes.length}
              </div>
              <BoxTable boxes={data.boxes} showProject />
            </>
          ) : (
            <EmptyBox>{me ? 'You own no boxes.' : `${firstName(name)} owns no boxes.`}</EmptyBox>
          )}
        </div>
      ) : null}

      {tab === 'sessions' ? (
        <SessionList
          sessions={data.sessions}
          boxes={data.boxes}
          error={data.loadErrors?.sessions}
        />
      ) : null}

      {tab === 'tasks' ? (
        <MemberTasks
          userId={userId}
          meId={meId}
          name={name}
          tasks={data.tasks}
          error={data.tasksError}
          workspaces={data.workspaces}
          members={data.members}
          workspacesError={data.loadErrors?.workspaces ?? data.loadErrors?.members}
          onChanged={onTasksChanged}
        />
      ) : null}
    </Page>
  );
}

function SessionList({
  sessions,
  boxes,
  error,
}: {
  sessions: HistorySession[] | null;
  boxes: Box[];
  error?: string;
}) {
  if (!sessions && error) {
    return (
      <div className="mt-4">
        <EmptyBox>
          <div>Sessions are unavailable.</div>
          <div className="mt-1.5 font-mono text-xs text-muted-foreground">{error}</div>
        </EmptyBox>
      </div>
    );
  }
  if (!sessions) return <div className="mt-4 text-sm text-muted-foreground">Loading…</div>;
  if (sessions.length === 0)
    return (
      <div className="mt-4">
        <EmptyBox>No sessions recorded.</EmptyBox>
      </div>
    );
  const known = new Set(boxes.map((b) => b.id));
  return (
    <Card className="mt-4 divide-y divide-border/60 overflow-hidden">
      {sessions.map((s) => {
        const at = s.lastTs ?? s.updatedAt;
        const title = s.title || `${s.agent} session ${s.id.slice(0, 8)}`;
        return (
          <div key={s.key} className="flex items-center gap-3 px-4 py-3 max-sm:flex-wrap">
            <Icons.clock className="size-4 flex-none text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13.5px]" title={title}>
                {title}
              </div>
              <div className="truncate font-mono text-[11px] text-muted-foreground">
                {s.agent}
                {s.account ? ` · ${subscriptionText(s.account)}` : ''} · {s.turns} turns
                {s.boxId ? (
                  <>
                    {' · '}
                    {known.has(s.boxId) ? (
                      <Link
                        href={`/boxes/${encodeURIComponent(s.boxId)}`}
                        className="hover:text-foreground hover:underline"
                      >
                        {s.boxName ?? s.boxId}
                      </Link>
                    ) : (
                      (s.boxName ?? s.boxId)
                    )}
                  </>
                ) : s.hostId ? (
                  ` · on ${s.hostId}`
                ) : null}
              </div>
            </div>
            <span className="font-mono text-[11px] text-muted-foreground">
              <Ago ms={Date.parse(at)} />
            </span>
          </div>
        );
      })}
    </Card>
  );
}
