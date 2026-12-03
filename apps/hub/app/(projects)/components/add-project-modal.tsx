'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, useTransition } from 'react';
import type { ReactNode } from 'react';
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
import { Input } from '@/components/ui/input';
import { formProblem, projectNameInput } from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';
import type { DirEntry } from '@/lib/boxes/backend-types';
import { newRepoRow, RepoListEditor, reposOfRows, type RepoRow } from './repo-list-editor';

type Mode = 'existing' | 'create' | 'repos';

export function AddProjectModal({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [mode, setMode] = useState<Mode>('existing');
  // `path` is the folder the picker is currently showing — what gets added in
  // 'existing' mode, and the PARENT of the new folder in 'create' mode.
  const [path, setPath] = useState('');
  const [parent, setParent] = useState<string | null>(null);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [git, setGit] = useState(false);
  // 'repos' mode: a multi-repo project, no folder on this machine.
  const [projectName, setProjectName] = useState('');
  const [rows, setRows] = useState<RepoRow[]>(() => [newRepoRow(), newRepoRow()]);

  // Load a directory into the picker. `dir` undefined = the host's home dir.
  const browse = useCallback(async (dir?: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await hubRpc.projects.browse(dir ? { path: dir } : {});
      setPath(res.path);
      setParent(res.parent);
      setEntries(res.entries);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void browse();
  }, [browse]);

  const trimmedName = name.trim();
  const nameProblem = formProblem(projectNameInput, trimmedName);

  const submitRepos = () => {
    setError(null);
    const repos = reposOfRows(rows);
    if (!projectName.trim()) {
      setError('name the project');
      return;
    }
    if (repos.length === 0) {
      setError('add at least one repo URL');
      return;
    }
    startTransition(async () => {
      let id: string;
      try {
        const res = await hubRpc.projects.createMultiRepo({ name: projectName.trim(), repos });
        id = res.project.id;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      onClose();
      router.push(`/projects/${encodeURIComponent(id)}`);
    });
  };

  const submit = () => {
    if (mode === 'repos') {
      submitRepos();
      return;
    }
    setError(null);
    const p = path.trim();
    if (!p) {
      setError('choose a folder');
      return;
    }
    if (mode === 'create' && nameProblem) {
      setError(nameProblem);
      return;
    }
    startTransition(async () => {
      try {
        await hubRpc.projects.add(
          mode === 'existing' ? { path: p } : { parent: p, name: trimmedName, git },
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      router.refresh();
      onClose();
    });
  };

  return (
    <Dialog onClose={onClose}>
      <DialogHeader>
        <DialogIcon>
          <Icons.folder />
        </DialogIcon>
        <div>
          <DialogTitle>Add project</DialogTitle>
          <DialogDescription>
            {mode === 'existing'
              ? 'Pick a folder on this machine'
              : mode === 'create'
                ? 'Pick where to create the new folder'
                : 'Several repos in one project, kept on the hub'}
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-2.5">
        <div className="flex gap-1.5" role="tablist" aria-label="Project source">
          <ModeButton active={mode === 'existing'} onClick={() => setMode('existing')}>
            Existing folder
          </ModeButton>
          <ModeButton active={mode === 'create'} onClick={() => setMode('create')}>
            Create new
          </ModeButton>
          <ModeButton active={mode === 'repos'} onClick={() => setMode('repos')}>
            Several repos
          </ModeButton>
        </div>

        {mode === 'repos' ? (
          <>
            <Field label="Name">
              <Input
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="shop"
                className="text-sm"
                disabled={pending}
              />
            </Field>
            <span className="text-xs font-medium text-secondary-foreground">Repos</span>
            <RepoListEditor rows={rows} onChange={setRows} disabled={pending} />
            <p className="text-xs text-muted-foreground">
              Each repo is cloned into its folder under /workspace. A repo can belong to several
              projects. To link a folder of clones on your computer instead, run{' '}
              <span className="font-mono text-secondary-foreground">agentbox project link</span> in
              it.
            </p>
          </>
        ) : null}

        <div className={mode === 'repos' ? 'hidden' : 'flex items-center gap-2'}>
          <Button
            variant="outline"
            className="flex-none px-2.5"
            onClick={() => void browse(parent ?? undefined)}
            disabled={!parent || loading}
            title="Up one level"
            aria-label="Up one level"
          >
            <Icons.arrowUp />
          </Button>
          <Input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="/Users/you/Projects/my-app"
            className="font-mono text-xs"
            onKeyDown={(e) => {
              if (e.key === 'Enter') void browse(path);
            }}
          />
        </div>

        <div
          className={
            mode === 'repos'
              ? 'hidden'
              : 'h-56 overflow-y-auto rounded-lg border border-border bg-background'
          }
        >
          {loading ? (
            <div className="px-3 py-2.5 font-mono text-xs text-muted-foreground">Loading…</div>
          ) : entries.length === 0 ? (
            <div className="px-3 py-2.5 font-mono text-xs text-muted-foreground">
              No subfolders here
            </div>
          ) : (
            entries.map((e) => (
              <button
                key={e.path}
                type="button"
                onClick={() => void browse(e.path)}
                className="flex w-full cursor-pointer items-center gap-2 border-0 border-b border-border/60 bg-transparent px-3 py-2 text-left text-[13px] transition-colors last:border-b-0 hover:bg-secondary"
              >
                <Icons.folder className="size-4 flex-none text-muted-foreground" />
                <span className="truncate">{e.name}</span>
                {e.isProject ? (
                  <span className="ml-auto flex-none rounded border border-[var(--green-line)] bg-[var(--green-soft)] px-1.5 py-px font-mono text-[10px] uppercase tracking-wide text-primary">
                    project
                  </span>
                ) : (
                  <Icons.chevR className="ml-auto size-3.5 flex-none text-[var(--faint)]" />
                )}
              </button>
            ))
          )}
        </div>

        {mode === 'create' ? (
          <>
            <Field label="Folder name">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="my-bot"
                className="font-mono text-xs"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') submit();
                }}
              />
            </Field>
            <p
              className="truncate font-mono text-xs text-muted-foreground"
              title={`${path}/${trimmedName}`}
            >
              {trimmedName
                ? `${path.replace(/\/$/, '')}/${trimmedName}`
                : 'The folder is created empty.'}
            </p>
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={git}
                onChange={(e) => setGit(e.target.checked)}
                className="mt-0.5 h-4 w-4 flex-none accent-primary"
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-secondary-foreground">
                  Initialize a git repository
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  git init on main, a .gitignore for .agentbox/, and an initial commit.
                </span>
              </span>
            </label>
          </>
        ) : null}

        {error ? <div className="font-mono text-xs text-destructive">{error}</div> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={pending}>
          Cancel
        </Button>
        <Button
          onClick={submit}
          disabled={
            pending || (mode !== 'repos' && loading) || (mode === 'create' && nameProblem !== null)
          }
        >
          {mode === 'existing'
            ? pending
              ? 'Adding…'
              : 'Add this folder'
            : pending
              ? 'Creating…'
              : 'Create project'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function ModeButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      size="sm"
      variant={active ? 'default' : 'outline'}
      role="tab"
      aria-selected={active}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-secondary-foreground">{label}</span>
      {children}
    </label>
  );
}
