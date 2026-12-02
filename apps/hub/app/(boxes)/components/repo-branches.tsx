'use client';

import { Icons } from '@/components/icons';
import { DRow } from '@/components/d-row';
import { Badge } from '@/components/ui/badge';
import type { BoxPr, BoxRepoView } from '@/lib/boxes/types';
import { cn } from '@/lib/utils';

const PR_TONE: Record<BoxPr['state'], string> = {
  open: 'text-[var(--green)] border-[var(--green-line)]',
  ready: 'text-[var(--green)] border-[var(--green-line)]',
  merged: 'text-[var(--violet)]',
  closed: 'text-muted-foreground',
};

/** `#12 open`, linked to the PR when its URL is known. */
export function PrBadge({ pr }: { pr: BoxPr }) {
  const label = `#${String(pr.number)} ${pr.state}`;
  const badge = (
    <Badge className={cn('whitespace-nowrap', PR_TONE[pr.state])} title={pr.repo}>
      {label}
    </Badge>
  );
  return pr.url ? (
    <a href={pr.url} target="_blank" rel="noreferrer" className="inline-flex">
      {badge}
    </a>
  ) : (
    badge
  );
}

/** A repo's name as the git commands take it: `.` is the repo at /workspace. */
export function repoLabel(repo: Pick<BoxRepoView, 'path'>): string {
  return repo.path === '.' ? '. (root)' : repo.path;
}

/** One chip per repo for the box header: `web agentbox/x #12 open`. */
export function RepoBranchChips({ repos }: { repos: readonly BoxRepoView[] }) {
  return (
    <>
      {repos.map((r) => (
        <span
          key={r.path}
          className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[13px]"
        >
          <Icons.branch className="size-3.5 flex-none" />
          <span className="text-foreground/80">{r.path}</span>
          <span className="truncate">{r.branch}</span>
          {r.pr ? <PrBadge pr={r.pr} /> : null}
        </span>
      ))}
    </>
  );
}

/** The Details card's branch rows, one per repo. */
export function RepoBranchRows({ repos }: { repos: readonly BoxRepoView[] }) {
  return (
    <>
      {repos.map((r) => (
        <DRow
          key={r.path}
          k={<span className="font-mono text-xs">{repoLabel(r)}</span>}
          v={
            <span className="inline-flex flex-wrap items-center justify-end gap-1.5 max-sm:justify-start">
              <span>{r.branch}</span>
              {r.pr ? <PrBadge pr={r.pr} /> : null}
            </span>
          }
          mono
        />
      ))}
    </>
  );
}
