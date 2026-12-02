'use client';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** One editable row: `path` empty means "the repo name". */
export interface RepoRow {
  key: number;
  url: string;
  path: string;
  primary: boolean;
}

let nextKey = 1;
export function newRepoRow(init: Partial<Omit<RepoRow, 'key'>> = {}): RepoRow {
  return { key: nextKey++, url: '', path: '', primary: false, ...init };
}

/** The rows as the API takes them: blank rows dropped, an empty folder left to the hub. */
export function reposOfRows(rows: readonly RepoRow[]) {
  return rows
    .filter((r) => r.url.trim())
    .map((r) => ({
      url: r.url.trim(),
      ...(r.path.trim() ? { path: r.path.trim() } : {}),
      ...(r.primary ? { primary: true } : {}),
    }));
}

/** The folder a URL lands in when none is typed (the hub uses the same rule). */
function defaultPath(url: string): string {
  return (
    url
      .trim()
      .replace(/\/+$/, '')
      .split(/[/:]/)
      .pop()
      ?.replace(/\.git$/i, '') ?? ''
  );
}

/**
 * The repos of a multi-repo project: a URL and its folder under `/workspace`
 * per row, one primary. The hub validates; this only shapes the input.
 */
export function RepoListEditor({
  rows,
  onChange,
  disabled,
}: {
  rows: RepoRow[];
  onChange: (rows: RepoRow[]) => void;
  disabled?: boolean;
}) {
  const set = (key: number, patch: Partial<RepoRow>) =>
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const makePrimary = (key: number) =>
    onChange(rows.map((r) => ({ ...r, primary: r.key === key })));
  const noPrimary = !rows.some((r) => r.primary);

  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => (
        <div
          key={r.key}
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-background p-2.5"
        >
          <div className="flex items-center gap-2">
            <Input
              aria-label={`Repo ${String(i + 1)} URL`}
              value={r.url}
              onChange={(e) => set(r.key, { url: e.target.value })}
              placeholder="git@github.com:acme/api.git"
              className="min-w-0 flex-1 font-mono text-xs"
              disabled={disabled}
              autoFocus={i === 0 && rows.length === 1}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
            <Button
              variant="outline"
              className="flex-none px-2.5"
              onClick={() => onChange(rows.filter((x) => x.key !== r.key))}
              disabled={disabled || rows.length === 1}
              aria-label={`Remove repo ${String(i + 1)}`}
              title="Remove"
            >
              <Icons.x />
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <label className="flex min-w-0 flex-1 items-center gap-2">
              <span className="flex-none font-mono text-xs text-muted-foreground">/workspace/</span>
              <Input
                aria-label={`Repo ${String(i + 1)} folder`}
                value={r.path}
                onChange={(e) => set(r.key, { path: e.target.value })}
                placeholder={defaultPath(r.url) || 'folder'}
                className="h-8 min-w-[8rem] flex-1 font-mono text-xs"
                disabled={disabled}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
            </label>
            <label className="flex flex-none items-center gap-1.5 text-xs text-secondary-foreground">
              <input
                type="radio"
                name="primary-repo"
                checked={r.primary || (noPrimary && i === 0)}
                onChange={() => makePrimary(r.key)}
                disabled={disabled}
                className="h-3.5 w-3.5 accent-primary"
              />
              Primary
            </label>
          </div>
        </div>
      ))}
      <div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onChange([...rows, newRepoRow()])}
          disabled={disabled || rows.length >= 32}
        >
          <Icons.plus />
          Add repo
        </Button>
      </div>
    </div>
  );
}
