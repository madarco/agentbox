'use client';

// Teams: groups of members inside the organization. For now a team is a label
// (boxes and projects will carry it); access stops at the organization.

import { useCallback, useEffect, useState } from 'react';
import type { Member, Team } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { PixelAvatar } from '@/components/pixel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { nameInput, parseForm } from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';
import { EmptyBox } from '@/app/(dashboard)/boxes/components/empty-box';
import { loginOf, useCan } from './identity';
import { errorMessage, FormDialog, SettingsPage } from './ui';

type Open =
  | { kind: 'create' }
  | { kind: 'rename'; team: Team }
  | { kind: 'delete'; team: Team }
  | { kind: 'add'; team: Team }
  | { kind: 'drop'; team: Team; userId: string; name: string }
  | null;

export default function TeamsPage() {
  const canManage = useCan('manageTeams');
  const [teams, setTeams] = useState<Team[] | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open>(null);

  const load = useCallback(async () => {
    try {
      const [t, m] = await Promise.all([hubRpc.iam.teams(), hubRpc.iam.members()]);
      setTeams(t.teams);
      setMembers(m.members);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const done = async () => {
    setOpen(null);
    await load();
  };

  return (
    <SettingsPage
      title="Teams"
      intro="Group members by what they work on. Everyone in the organization still sees every box."
      action={
        canManage ? (
          <Button size="sm" onClick={() => setOpen({ kind: 'create' })}>
            <Icons.plus /> New team
          </Button>
        ) : null
      }
    >
      <div className="mt-8">
        {error ? (
          <EmptyBox>
            <div>Couldn’t load teams.</div>
            <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
          </EmptyBox>
        ) : !teams ? (
          <div className="text-sm text-muted-foreground">Loading…</div>
        ) : (
          <div className="grid gap-4">
            {teams.map((team) => (
              <Card key={team.id} className="overflow-hidden">
                <div className="flex items-center gap-3 border-b border-border/60 p-4 px-5 max-sm:flex-wrap">
                  <div className="min-w-0 flex-1 max-sm:basis-full">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold">{team.name}</span>
                      {team.isDefault ? <Badge>default</Badge> : null}
                    </div>
                    <div className="text-[11.5px] text-muted-foreground">
                      {team.members.length} {team.members.length === 1 ? 'member' : 'members'}
                    </div>
                  </div>
                  {canManage ? (
                    <div className="flex gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setOpen({ kind: 'add', team })}
                      >
                        Add member
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setOpen({ kind: 'rename', team })}
                      >
                        Rename
                      </Button>
                      {!team.isDefault ? (
                        <Button
                          size="xs"
                          variant="destructive"
                          onClick={() => setOpen({ kind: 'delete', team })}
                        >
                          Delete
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                {team.members.length === 0 ? (
                  <div className="p-4 px-5 text-[13px] text-muted-foreground">No members yet.</div>
                ) : (
                  <div className="divide-y divide-border/60">
                    {team.members.map((m) => (
                      <div key={m.userId} className="flex items-center gap-3 px-5 py-2.5">
                        <PixelAvatar login={loginOf(m.email)} name={m.name} size={24} />
                        <div className="min-w-0 flex-1 max-sm:basis-full">
                          <span className="text-[13px]">{m.name}</span>{' '}
                          <span className="font-mono text-[11.5px] text-muted-foreground">
                            {m.email}
                          </span>
                        </div>
                        {canManage ? (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`Remove ${m.name} from ${team.name}`}
                            title="Remove from team"
                            onClick={() =>
                              setOpen({ kind: 'drop', team, userId: m.userId, name: m.name })
                            }
                          >
                            <Icons.x />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            ))}
          </div>
        )}
      </div>

      {open?.kind === 'create' || open?.kind === 'rename' ? (
        <TeamNameDialog
          team={open.kind === 'rename' ? open.team : null}
          onClose={() => setOpen(null)}
          onDone={done}
        />
      ) : null}
      {open?.kind === 'delete' ? (
        <FormDialog
          icon={Icons.trash}
          title={`Delete ${open.team.name}?`}
          submitLabel="Delete team"
          busyLabel="Deleting…"
          destructive
          onClose={() => setOpen(null)}
          onSubmit={async () => {
            await hubRpc.iam.deleteTeam({ id: open.team.id });
            await done();
          }}
        >
          <div className="text-[13px] text-muted-foreground">
            Its members stay in the organization.
          </div>
        </FormDialog>
      ) : null}
      {open?.kind === 'add' ? (
        <AddMemberDialog
          team={open.team}
          members={members.filter((m) => !open.team.members.some((x) => x.userId === m.userId))}
          onClose={() => setOpen(null)}
          onDone={done}
        />
      ) : null}
      {open?.kind === 'drop' ? (
        <FormDialog
          icon={Icons.x}
          title={`Remove ${open.name} from ${open.team.name}?`}
          submitLabel="Remove from team"
          busyLabel="Removing…"
          destructive
          onClose={() => setOpen(null)}
          onSubmit={async () => {
            await hubRpc.iam.removeTeamMember({ id: open.team.id, userId: open.userId });
            await done();
          }}
        >
          <div className="text-[13px] text-muted-foreground">They stay in the organization.</div>
        </FormDialog>
      ) : null}
    </SettingsPage>
  );
}

function TeamNameDialog({
  team,
  onClose,
  onDone,
}: {
  team: Team | null;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [name, setName] = useState(team?.name ?? '');
  const next = name.trim();
  return (
    <FormDialog
      icon={team ? Icons.pencil : Icons.plus}
      title={team ? 'Rename team' : 'New team'}
      submitLabel={team ? 'Save name' : 'Create team'}
      busyLabel={team ? 'Saving…' : 'Creating…'}
      canSubmit={next.length > 0 && next !== team?.name}
      onClose={onClose}
      onSubmit={async () => {
        const name = parseForm(nameInput, next);
        if (team) await hubRpc.iam.updateTeam({ id: team.id, name });
        else await hubRpc.iam.createTeam({ name });
        await onDone();
      }}
    >
      <div>
        <Label htmlFor="team-name">Name</Label>
        <Input
          id="team-name"
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
          autoComplete="off"
          autoFocus
        />
      </div>
    </FormDialog>
  );
}

function AddMemberDialog({
  team,
  members,
  onClose,
  onDone,
}: {
  team: Team;
  members: Member[];
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [userId, setUserId] = useState(members[0]?.userId ?? '');
  return (
    <FormDialog
      icon={Icons.users}
      title={`Add a member to ${team.name}`}
      submitLabel="Add to team"
      busyLabel="Adding…"
      canSubmit={Boolean(userId)}
      onClose={onClose}
      onSubmit={async () => {
        await hubRpc.iam.addTeamMember({ id: team.id, userId });
        await onDone();
      }}
    >
      {members.length === 0 ? (
        <div className="text-[13px] text-muted-foreground">
          Everyone in the organization is already in this team.
        </div>
      ) : (
        <div>
          <Label htmlFor="team-member">Member</Label>
          <Select
            id="team-member"
            wrapperClassName="w-full"
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
          >
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.name} ({m.email})
              </option>
            ))}
          </Select>
        </div>
      )}
    </FormDialog>
  );
}
