'use client';

import { useParams } from 'next/navigation';
import { Ago } from '@/components/ago';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { useStore } from '@/lib/boxes/store';
import { BackLink } from '@/components/back-link';
import { BoxTable } from '@/app/(boxes)/components/box-table';
import { ScopeToggle, useBoxScope, useMeId } from '@/app/(boxes)/components/owners';
import { hubNamesOwners, inScope } from '@/app/(boxes)/lib/owner-view';
import { CreateBoxButton } from '@/app/(boxes)/components/create-box-modal';
import { DeleteProjectButton } from '@/app/(projects)/components/delete-project-button';
import { EmptyBox } from '@/components/empty-box';
import { SectionLabel } from '@/components/section-label';
import { Stat, StatGrid } from '@/components/stat-grid';
import { ProjectBots } from './project-bots';
import { ProjectSeed } from './project-seed';
import { ProjectConfigButton } from './project-config-button';
import { EditReposButton, ProjectRepos } from './project-repos';

/** An https(s) origin is clickable; an scp/ssh remote is shown as plain text. */
function originHref(url: string): string | null {
  return /^https?:\/\//i.test(url) ? url.replace(/\.git$/i, '') : null;
}

export default function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { project, boxesFor } = useStore();
  const proj = project(id);
  const [scope, setScope] = useBoxScope();
  const meId = useMeId();

  if (!proj) {
    return (
      <div className="mx-auto w-full max-w-[1180px] px-6 pb-16 pt-6 max-sm:px-4">
        <BackLink to="/">All boxes</BackLink>
        <EmptyBox>Project not found.</EmptyBox>
      </div>
    );
  }

  const boxes = boxesFor(id);
  const owned = hubNamesOwners(boxes);
  const scoped = owned ? boxes.filter((b) => inScope(b, scope, meId)) : boxes;
  const running = boxes.filter((b) => b.status === 'running').length;
  const branch = proj.currentBranch || proj.defaultBranch;
  const origin = proj.originUrl?.trim() || null;
  const href = origin ? originHref(origin) : null;
  const multi = proj.kind === 'multi-repo';

  return (
    <div className="mx-auto w-full max-w-[1180px] px-6 pb-16 pt-6 max-sm:px-4">
      <BackLink to="/">All boxes</BackLink>

      <div className="flex items-start gap-4 max-md:flex-col">
        <div className="min-w-0">
          <h1 className="flex items-center gap-3 text-[26px] font-semibold leading-tight tracking-[-0.025em]">
            <span className="grid size-[26px] flex-none place-items-center rounded-md border border-[var(--green-line)] bg-[var(--green-soft)] text-[var(--green-ink)]">
              <Icons.folder className="size-[15px]" />
            </span>
            <span className="min-w-0 [overflow-wrap:anywhere]">{proj.name}</span>
          </h1>
          <div className="mt-1.5 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            <span className="font-mono text-secondary-foreground">
              {multi ? `${String(proj.repos?.length ?? 0)} repos` : (origin ?? proj.repo)}
            </span>
            {branch && !multi ? (
              <>
                {' '}
                · branch <span className="font-mono text-secondary-foreground">{branch}</span>
              </>
            ) : null}{' '}
            · {proj.provider}
          </div>
        </div>
        <div className="ml-auto flex flex-none flex-wrap gap-2 max-md:ml-0">
          {href && !multi ? (
            <Button variant="outline" href={href} target="_blank" rel="noopener">
              <Icons.repo />
              Repo
            </Button>
          ) : null}
          {/* A repo project's agentbox.yaml is the one committed in its repo. */}
          {multi ? <EditReposButton project={proj} /> : null}
          {multi ? <ProjectConfigButton projectId={proj.id} projectName={proj.name} /> : null}
          {boxes.length === 0 ? <DeleteProjectButton project={proj} redirectHome /> : null}
          <CreateBoxButton project={proj} />
        </div>
      </div>

      <div className="mt-5">
        <StatGrid>
          <Stat k="Boxes" v={boxes.length} icon={Icons.box} />
          <Stat k="Running" v={running} icon={Icons.activity} />
          <Stat k="Provider" v={proj.provider} mono />
          <Stat k="Created" v={<Ago ms={proj.createdAt} />} mono />
        </StatGrid>
      </div>

      {multi ? <ProjectRepos project={proj} /> : null}

      <ProjectSeed projectId={id} multiRepo={multi} />

      {/* Restore lives on the project, not on a box: a bundle outlives the box it
          came from, so there is usually no box left to click. Self-hides when the
          project holds no bots. */}
      <ProjectBots project={proj} />

      <SectionLabel right={owned ? <ScopeToggle value={scope} onChange={setScope} /> : null}>
        Boxes
      </SectionLabel>
      {scoped.length ? (
        <BoxTable boxes={scoped} showOwner={owned && scope === 'team'} />
      ) : boxes.length ? (
        <EmptyBox>
          <div className="font-medium text-foreground">No boxes of yours here</div>
          <div className="mt-1">Switch to Team to see everyone&rsquo;s.</div>
        </EmptyBox>
      ) : (
        <EmptyBox>
          <div className="font-medium text-foreground">No boxes yet</div>
          <div className="mt-1">Create one to start an agent on this project.</div>
        </EmptyBox>
      )}
    </div>
  );
}
