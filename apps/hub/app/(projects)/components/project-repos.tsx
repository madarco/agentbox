'use client';

import { useState, useTransition } from 'react';
import { useDenied } from '@/app/(iam)/components/identity';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogIcon,
  DialogTitle,
} from '@/components/ui/dialog';
import { SectionLabel } from '@/components/section-label';
import { hubRpc } from '@/lib/orpc-client';
import type { Project } from '@/lib/boxes/types';
import { newRepoRow, RepoListEditor, reposOfRows, type RepoRow } from './repo-list-editor';

/** An https(s) URL is clickable; an scp/ssh remote is shown as plain text. */
function repoHref(url: string): string | null {
  return /^https?:\/\//i.test(url) ? url.replace(/\.git$/i, '') : null;
}

/** A multi-repo project's repos, and the folders linked to it on each machine. */
export function ProjectRepos({ project }: { project: Project }) {
  const repos = project.repos ?? [];
  const hosts = Object.entries(project.hosts ?? {});
  return (
    <>
      <SectionLabel>Repos</SectionLabel>
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        {repos.map((r) => {
          const href = repoHref(r.url);
          return (
            <div
              key={r.path}
              className="flex items-center gap-3 border-b border-border px-3.5 py-2.5 last:border-b-0 max-sm:flex-col max-sm:items-start max-sm:gap-1"
            >
              <span className="flex flex-none items-center gap-2 font-mono text-[13px] text-foreground">
                <Icons.repo className="size-3.5 text-muted-foreground" />
                {r.path}
              </span>
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener"
                  className="min-w-0 truncate font-mono text-xs text-muted-foreground hover:text-foreground"
                >
                  {r.url}
                </a>
              ) : (
                <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                  {r.url}
                </span>
              )}
              {r.primary ? (
                <span className="ml-auto flex-none rounded border border-[var(--green-line)] bg-[var(--green-soft)] px-1.5 py-px font-mono text-[10px] uppercase tracking-wide text-primary max-sm:ml-0">
                  primary
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
      {hosts.length ? (
        <div className="mt-2 flex flex-col gap-0.5 text-xs text-muted-foreground">
          {hosts.map(([id, h]) => (
            <div key={id} className="[overflow-wrap:anywhere]">
              Linked folder on <span className="text-secondary-foreground">{h.label ?? id}</span>:{' '}
              <span className="font-mono text-secondary-foreground">{h.folder}</span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** Edit a multi-repo project's repos, in a modal. */
export function EditReposButton({ project }: { project: Project }) {
  const denied = useDenied('manageProjects');
  const [open, setOpen] = useState(false);
  if (denied) return null;
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Icons.pencil />
        Repos
      </Button>
      {open ? <EditReposModal project={project} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function EditReposModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const [rows, setRows] = useState<RepoRow[]>(() =>
    (project.repos ?? []).map((r) =>
      newRepoRow({ url: r.url, path: r.path, primary: !!r.primary }),
    ),
  );
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const save = () => {
    setError(null);
    const repos = reposOfRows(rows);
    if (repos.length === 0) {
      setError('a project needs at least one repo');
      return;
    }
    startTransition(async () => {
      try {
        await hubRpc.projects.putRepos({ params: { id: project.id }, body: { repos } });
        onClose();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });
  };

  return (
    <Dialog onClose={onClose} className="max-w-[640px]">
      <DialogHeader>
        <DialogIcon>
          <Icons.repo />
        </DialogIcon>
        <div className="min-w-0">
          <DialogTitle>Repos</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {project.name}: boxes created from now on hold these repos.
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-2.5">
        <RepoListEditor rows={rows} onChange={setRows} disabled={pending} />
        {error ? (
          <div role="alert" className="font-mono text-xs text-destructive [overflow-wrap:anywhere]">
            {error}
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={pending}>
          Cancel
        </Button>
        <Button onClick={save} disabled={pending}>
          {pending ? 'Saving…' : 'Save'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
