'use client';

// A member page's tasks: the ones on the person's list (each naming who added
// it) and the ones they added to someone else's (each naming whose list it is
// on). Adding a task for anyone is any member's; moving one to another list is
// an admin's, as the API decides.

import { useState } from 'react';
import type { Member, WorkTask } from '@agentbox/hub-api';
import { OwnerChip } from '@/app/(boxes)/components/owners';
import { firstName } from '@/app/(boxes)/lib/owner-view';
import { useDenied } from '@/app/(iam)/components/identity';
import { FormDialog } from '@/app/(iam)/components/ui';
import { DisabledTip } from '@/components/disabled-tip';
import { EmptyBox } from '@/components/empty-box';
import { Icons } from '@/components/icons';
import { SectionLabel } from '@/components/section-label';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import type { WorkspaceView } from '@/lib/boxes/types';
import { hubRpc } from '@/lib/orpc-client';

const STATUS_LABEL: Record<string, string> = {
  todo: 'to do',
  in_progress: 'in progress',
  blocked: 'blocked',
  done: 'done',
};

const STATUS_CLASS: Record<string, string> = {
  todo: '',
  in_progress: 'badge-run',
  blocked: 'badge-warn',
  done: 'badge-pause',
};

/** Open tasks first, each group in list order (the order is the priority). */
function byStatus(a: WorkTask, b: WorkTask): number {
  const done = Number(a.status === 'done') - Number(b.status === 'done');
  return done || a.order - b.order;
}

export function MemberTasks({
  userId,
  meId,
  name,
  tasks,
  workspaces,
  members,
  onChanged,
  error,
  workspacesError,
}: {
  userId: string;
  meId: string;
  name: string;
  tasks: WorkTask[] | null;
  workspaces: WorkspaceView[] | null;
  members: Member[] | null;
  onChanged?: () => Promise<void> | void;
  error?: string | null;
  /** Why the workspaces or members did not load: New task cannot be filled in. */
  workspacesError?: string;
}) {
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState<WorkTask | null>(null);
  const moveDenied = useDenied('manageProjects');
  const me = userId === meId;
  const first = me ? 'you' : firstName(name);
  const isMember = members ? members.some((m) => m.userId === userId) : true;
  if (!tasks) {
    return error ? (
      <div className="mt-4">
        <EmptyBox>
          <div>Couldn’t load tasks.</div>
          <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
        </EmptyBox>
      </div>
    ) : (
      <div className="mt-4 text-sm text-muted-foreground">Loading…</div>
    );
  }
  const wsName = new Map((workspaces ?? []).map((w) => [w.id, w.name]));
  const onList = tasks.filter((t) => t.assigneeUserId === userId).sort(byStatus);
  const forOthers = tasks
    .filter((t) => t.authorUserId === userId && t.assigneeUserId !== userId)
    .sort(byStatus);
  const noWorkspace = workspaces !== null && workspaces.length === 0;

  const row = (t: WorkTask, show: 'author' | 'assignee') => {
    const person = show === 'author' ? t.author : t.assignee;
    const sameAsList = show === 'author' && t.authorUserId === t.assigneeUserId;
    return (
      <div key={t.id} className="flex items-center gap-3 px-4 py-3 max-sm:flex-wrap">
        <Badge
          className={`flex-none px-1.5 py-0 text-[10.5px] ${STATUS_CLASS[t.status] ?? ''}`}
          title={`Status: ${STATUS_LABEL[t.status] ?? t.status}`}
        >
          {STATUS_LABEL[t.status] ?? t.status}
        </Badge>
        <div className="min-w-0 flex-1">
          <div
            className={`truncate text-[13.5px] ${t.status === 'done' ? 'text-muted-foreground line-through decoration-border' : ''}`}
            title={t.description ?? t.title}
          >
            {t.title}
          </div>
          <div className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] text-muted-foreground">
            <span className="truncate font-mono">{wsName.get(t.workspaceId) ?? t.workspaceId}</span>
            {person && !sameAsList ? (
              <>
                <span>·</span>
                <span>{show === 'author' ? 'from' : 'for'}</span>
                <OwnerChip user={person} meId={meId} size={14} />
              </>
            ) : show === 'assignee' && !person ? (
              <span>· on nobody&apos;s list</span>
            ) : null}
            {t.boxId ? (
              <span className="truncate font-mono">· box {t.boxId.slice(0, 8)}</span>
            ) : null}
          </div>
        </div>
        {t.status === 'done' ? null : moveDenied ? (
          <DisabledTip reason={moveDenied}>
            <Button size="sm" variant="ghost" disabled>
              Move&hellip;
            </Button>
          </DisabledTip>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setMoving(t)}
            title="Put this task on another person's list"
          >
            Move&hellip;
          </Button>
        )}
      </div>
    );
  };

  return (
    <div className="mt-4">
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-[12.5px] text-muted-foreground">
          {me ? 'Your' : `${first}'s`} manager takes the tasks on {me ? 'your' : 'their'} list, and
          the boxes it starts run as {me ? 'you' : 'them'}.
        </p>
        {isMember ? (
          workspacesError && (workspaces === null || members === null) ? (
            <DisabledTip reason={`Can’t add a task: ${workspacesError}`}>
              <Button size="sm" disabled>
                <Icons.plus /> New task
              </Button>
            </DisabledTip>
          ) : noWorkspace ? (
            <DisabledTip reason="No workspace on this hub yet: a manager session creates one">
              <Button size="sm" disabled>
                <Icons.plus /> New task
              </Button>
            </DisabledTip>
          ) : (
            <Button size="sm" onClick={() => setAdding(true)} disabled={workspaces === null}>
              <Icons.plus /> {me ? 'New task' : `New task for ${first}`}
            </Button>
          )
        ) : null}
      </div>

      <SectionLabel>{me ? 'On your list' : `On ${first}'s list`}</SectionLabel>
      {onList.length ? (
        <Card className="divide-y divide-border/60 overflow-hidden">
          {onList.map((t) => row(t, 'author'))}
        </Card>
      ) : (
        <EmptyBox>No tasks.</EmptyBox>
      )}

      {forOthers.length ? (
        <>
          <SectionLabel>
            {me ? 'Added by you for others' : `Added by ${first} for others`}
          </SectionLabel>
          <Card className="divide-y divide-border/60 overflow-hidden">
            {forOthers.map((t) => row(t, 'assignee'))}
          </Card>
        </>
      ) : null}

      {adding && workspaces ? (
        <NewTaskDialog
          workspaces={workspaces}
          members={members}
          meId={meId}
          forUserId={userId}
          onClose={() => setAdding(false)}
          onDone={async () => {
            setAdding(false);
            await onChanged?.();
          }}
        />
      ) : null}
      {moving ? (
        <MoveTaskDialog
          task={moving}
          members={members}
          meId={meId}
          onClose={() => setMoving(null)}
          onDone={async () => {
            setMoving(null);
            await onChanged?.();
          }}
        />
      ) : null}
    </div>
  );
}

function PersonSelect({
  id,
  value,
  onChange,
  members,
  meId,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  members: Member[] | null;
  meId: string;
}) {
  return (
    <Select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={!members}
      wrapperClassName="w-full"
    >
      {(members ?? []).map((m) => (
        <option key={m.userId} value={m.userId}>
          {m.userId === meId ? `${m.name} (me)` : m.name}
        </option>
      ))}
    </Select>
  );
}

export function NewTaskDialog({
  workspaces,
  members,
  meId,
  forUserId,
  onClose,
  onDone,
}: {
  workspaces: WorkspaceView[];
  members: Member[] | null;
  meId: string;
  forUserId: string;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [assignee, setAssignee] = useState(forUserId);
  return (
    <FormDialog
      icon={Icons.list}
      title="New task"
      description="It goes on that person's list. Their manager picks it up, and the box it starts runs as them."
      submitLabel="Add task"
      busyLabel="Adding…"
      canSubmit={workspaceId !== '' && title.trim() !== '' && assignee !== ''}
      onClose={onClose}
      onSubmit={async () => {
        await hubRpc.workspaces.addTask({
          params: { id: workspaceId },
          body: {
            title: title.trim(),
            ...(description.trim() ? { description: description.trim() } : {}),
            createdBy: 'human',
            assigneeUserId: assignee,
          },
        });
        await onDone();
      }}
    >
      <div className="grid gap-1.5">
        <Label htmlFor="task-for">For</Label>
        <PersonSelect
          id="task-for"
          value={assignee}
          onChange={setAssignee}
          members={members}
          meId={meId}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="task-ws">Workspace</Label>
        <Select
          id="task-ws"
          value={workspaceId}
          onChange={(e) => setWorkspaceId(e.target.value)}
          wrapperClassName="w-full"
        >
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </Select>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="task-title">Title</Label>
        <Input
          id="task-title"
          autoFocus
          maxLength={300}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add rate limiting to the webhook endpoints"
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="task-notes">
          Details <span className="font-normal text-muted-foreground/70">(optional)</span>
        </Label>
        <Textarea
          id="task-notes"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
    </FormDialog>
  );
}

export function MoveTaskDialog({
  task,
  members,
  meId,
  onClose,
  onDone,
}: {
  task: WorkTask;
  members: Member[] | null;
  meId: string;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [assignee, setAssignee] = useState(task.assigneeUserId ?? meId);
  return (
    <FormDialog
      icon={Icons.user}
      title="Move task"
      description={`“${task.title}” goes to the chosen person's list; their manager picks it up from there.`}
      submitLabel="Move"
      busyLabel="Moving…"
      canSubmit={assignee !== '' && assignee !== task.assigneeUserId}
      onClose={onClose}
      onSubmit={async () => {
        await hubRpc.workspaces.updateTask({
          params: { id: task.workspaceId, taskId: task.id },
          body: { assigneeUserId: assignee },
        });
        await onDone();
      }}
    >
      <div className="grid gap-1.5">
        <Label htmlFor="move-for">For</Label>
        <PersonSelect
          id="move-for"
          value={assignee}
          onChange={setAssignee}
          members={members}
          meId={meId}
        />
      </div>
    </FormDialog>
  );
}
