'use client';

// The Usage page's Share: a name and a period on top, then either the public page
// on agent-box.sh (the default) or an image of the card (made on this hub, nothing
// published) to copy or download. The page mode previews the exact `UsageShare` the hub will
// post (as the page, rendered by the same `UsageView`, public variant, or as its
// JSON); Publish sends it back as `share` and the hub only checks it against the
// schema. Below, the shares this hub made, each with Delete. PURE REST CLIENT: the
// hub renders the images and posts to and deletes on agent-box.sh; the browser only
// calls /api/v1/usage/share and /api/v1/usage/share/image.

import type { RangeId, UsageShare } from '@agentbox/usage-view';
import { UsageView } from '@agentbox/usage-view/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tabs } from '@/components/ui/tabs';
import { Icons } from '@/components/icons';
import { localDay, usageShareBody, withShareName } from '@/app/(usage)/lib/usage-page';
import { formProblem, shareNameInput } from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';

interface Preview {
  share: UsageShare;
  endpoint: string;
  bytes: number;
}
interface Posted {
  url: string;
  id: string;
  createdAt: string;
}
interface PastShare {
  id: string;
  url: string;
  origin: string;
  createdAt: string;
}
interface Settings {
  endpoint: string | null;
  endpointError?: string;
  shares: PastShare[];
  lastName: string | null;
}

type Period = '1d' | '7d' | '30d' | '90d' | 'year';
const PERIODS: { id: Period; label: string }[] = [
  { id: '1d', label: 'Today' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
  { id: '90d', label: '90 days' },
  { id: 'year', label: 'Year' },
];
const periodOf = (range: RangeId): Period =>
  PERIODS.some((p) => p.id === range) ? (range as Period) : '30d';

type Format = 'wide' | 'square';
const FORMATS: { id: Format; label: string }[] = [
  { id: 'wide', label: 'Wide 1200 × 630' },
  { id: 'square', label: 'Square 1080 × 1080' },
];

/** POST /usage/share: the preview's or the posted share's body. */
async function postShare<T>(input: Parameters<typeof hubRpc.usage.share>[0]): Promise<T> {
  return (await hubRpc.usage.share(input)).body as T;
}

/** POST /usage/share/image: the card as a PNG, made on the hub. */
async function cardImage(share: UsageShare, format: Format, signal: AbortSignal): Promise<Blob> {
  const { png } = await hubRpc.usage.shareImage({ share, format }, { signal });
  const bin = atob(png);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'image/png' });
}

const host = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
};

const day = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** A label that reads `done` for a moment after `flash()`. */
function useFlash(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  return [
    on,
    () => {
      setOn(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setOn(false), 1500);
    },
  ];
}

export function ShareDialog({
  range,
  tz,
  subscription,
  onClose,
}: {
  range: RangeId;
  tz: string;
  subscription: string | undefined;
  onClose: () => void;
}) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [name, setName] = useState('');
  const [period, setPeriod] = useState<Period>(() => periodOf(range));
  const [mode, setMode] = useState<'image' | 'page'>('page');
  const [format, setFormat] = useState<Format>('wide');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [image, setImage] = useState<{ blob: Blob; url: string } | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [posting, setPosting] = useState(false);
  const [posted, setPosted] = useState<Posted | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  // A delete takes a public page down for good: the first click arms it.
  const [armed, setArmed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkCopied, flashLink] = useFlash();
  const [imageCopied, flashImage] = useFlash();
  const [tab, setTab] = useState<'page' | 'json'>('page');
  const today = useRef(localDay()).current;

  const refresh = useCallback(async (): Promise<Settings> => {
    const s = (await hubRpc.usage.shares()) as Settings;
    setSettings(s);
    return s;
  }, []);

  useEffect(() => {
    let live = true;
    void refresh()
      .then((s) => {
        if (live) setName((n) => n || s.lastName || '');
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [refresh]);

  // The period's share, built by the hub without a name: the name is swapped in here.
  useEffect(() => {
    let live = true;
    setPreview(null);
    setPosted(null);
    void postShare<Preview>(usageShareBody(period, today, tz, subscription, '', true))
      .then((p) => {
        if (live) setPreview(p);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [period, tz, subscription, today]);

  const typed = name.trim();
  const valid = typed === '' || formProblem(shareNameInput, typed) === null;
  // The one object the image, the page preview, the JSON tab and the POST all use.
  const shown: UsageShare | null = useMemo(
    () => (preview ? withShareName(preview.share, typed && valid ? typed : undefined) : null),
    [preview, typed, valid],
  );
  const json = useMemo(
    () => (shown && tab === 'json' ? JSON.stringify(shown, null, 2) : ''),
    [shown, tab],
  );
  // The server measured the share without a name; a name adds `"name":"…",`.
  const bytes = preview ? preview.bytes + (shown?.name ? shown.name.length + 10 : 0) : 0;

  // The card for what is shown, re-made a moment after the name stops changing.
  useEffect(() => {
    if (!shown || (mode === 'page' && !posted)) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      setImageBusy(true);
      cardImage(shown, mode === 'page' ? 'wide' : format, ctl.signal)
        .then((blob) => {
          setImage((old) => {
            if (old) URL.revokeObjectURL(old.url);
            return { blob, url: URL.createObjectURL(blob) };
          });
        })
        .catch((e: unknown) => {
          if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (!ctl.signal.aborted) setImageBusy(false);
        });
    }, 300);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [shown, format, mode, posted]);
  useEffect(() => () => void (image && URL.revokeObjectURL(image.url)), [image]);

  const fileName = `agentbox-usage-${period}-${mode === 'page' ? 'wide' : format}.png`;

  const copyImage = async (): Promise<void> => {
    if (!image) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': image.blob })]);
      flashImage();
    } catch {
      setError('This browser would not copy the image: use Download instead.');
    }
  };

  const submit = useCallback(async () => {
    if (!valid || posting || !shown) return;
    setPosting(true);
    setError(null);
    try {
      setPosted(
        await postShare<Posted>({
          ...usageShareBody(period, today, tz, subscription, '', false),
          share: shown,
        }),
      );
      await refresh().catch(() => undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPosting(false);
    }
  }, [valid, posting, shown, period, today, tz, subscription, refresh]);

  const remove = async (id: string): Promise<void> => {
    if (deleting) return;
    if (armed !== id) {
      setArmed(id);
      return;
    }
    setArmed(null);
    setDeleting(id);
    setError(null);
    try {
      await hubRpc.usage.deleteShare({ id });
      if (posted?.id === id) setPosted(null);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeleting(null);
    }
  };

  const copyLink = async (): Promise<void> => {
    if (!posted) return;
    try {
      await navigator.clipboard.writeText(posted.url);
      flashLink();
    } catch {
      setError('Copy failed: select the link and copy it by hand.');
    }
  };

  const endpoint = preview?.endpoint ?? settings?.endpoint ?? 'https://agent-box.sh/api/share';
  const site = host(endpoint);
  const origin = originOf(endpoint);
  // agent-box.sh serves `/s/<id>` next to `/api/share`; another layout, we can't say.
  const guessable = (() => {
    try {
      return new URL(endpoint).pathname === '/api/share';
    } catch {
      return false;
    }
  })();
  const past = settings?.shares ?? [];

  const imageActions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" onClick={() => void copyImage()} disabled={!image || imageBusy}>
        {imageCopied ? <Icons.check /> : <Icons.copy />}
        {imageCopied ? 'Copied' : 'Copy image'}
      </Button>
      {image ? (
        <Button variant="outline" href={image.url} download={fileName}>
          <Icons.download />
          Download PNG
        </Button>
      ) : (
        <Button variant="outline" disabled>
          <Icons.download />
          Download PNG
        </Button>
      )}
    </div>
  );

  return (
    <Dialog onClose={onClose} className="max-w-[min(1240px,calc(100vw-48px))]">
      <div className="border-b border-border/70 px-5 pb-4 pt-5 pr-14">
        <div className="text-lg font-semibold leading-tight tracking-tight">Share your work</div>
        <p className="mt-1 text-[13px] leading-snug text-muted-foreground">
          Show what your agents did. Numbers only: no project, box, branch or pull request names
          leave this hub.
        </p>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 border-b border-border/70 px-5 py-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
        <div className="min-w-0">
          <label htmlFor="share-name" className="text-[13px] font-medium">
            Name to show <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Input
            id="share-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Your name"
            maxLength={39}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={!valid}
            aria-describedby="share-name-hint"
            className="mt-1.5 h-10 text-base font-medium"
          />
          <p
            id="share-name-hint"
            className={`mt-1.5 text-xs ${valid ? 'text-muted-foreground' : 'text-destructive'}`}
          >
            {valid
              ? 'Shown on the page and the images. Plain text, not an account.'
              : "Letters, digits, single spaces and . _ ' -, up to 39, starting with a letter or digit."}
          </p>
        </div>
        <div className="min-w-0 md:pb-6">
          <div className="mb-1.5 text-[13px] font-medium">Period</div>
          <Tabs
            label="Period"
            items={PERIODS}
            value={period}
            onChange={setPeriod}
            className="flex w-full md:w-auto [&>button]:flex-1 [&>button]:px-1.5 sm:[&>button]:px-3"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-2 pt-4">
        <Tabs
          label="Share as"
          items={[
            { id: 'page', label: 'Public page' },
            { id: 'image', label: 'Image' },
          ]}
          value={mode}
          onChange={setMode}
        />
        {mode === 'image' ? (
          <Tabs label="Format" items={FORMATS} value={format} onChange={setFormat} />
        ) : (
          !posted &&
          shown && (
            <div className="flex items-center gap-3">
              <span className="truncate text-xs text-muted-foreground">
                {(bytes / 1024).toFixed(1)} KB sent to {site}
              </span>
              <Tabs
                label="Preview"
                items={[
                  { id: 'page', label: 'Page' },
                  { id: 'json', label: 'JSON' },
                ]}
                value={tab}
                onChange={setTab}
              />
            </div>
          )
        )}
      </div>

      {mode === 'image' ? (
        <div className="px-5 pb-5">
          <div
            className="relative grid min-h-[260px] place-items-center overflow-hidden rounded-xl border border-border/70 p-6 sm:p-8"
            style={{
              background:
                'radial-gradient(70% 110% at 0% 0%, var(--green-line) 0%, transparent 60%), radial-gradient(60% 90% at 100% 100%, var(--green-line) 0%, transparent 60%), var(--green-soft)',
            }}
          >
            {image ? (
              <img
                src={image.url}
                alt="The card that will be copied"
                className={`h-auto max-h-[min(54vh,560px)] w-auto max-w-full rounded-lg shadow-[0_18px_50px_-12px_rgba(20,40,30,0.35)] ring-1 ring-black/5 transition-opacity ${imageBusy ? 'opacity-60' : ''}`}
              />
            ) : (
              <div className="text-sm text-muted-foreground" aria-busy={!error}>
                {error && !shown ? 'No preview.' : 'Making the image…'}
              </div>
            )}
          </div>
          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            {imageActions}
            <p className="text-xs text-muted-foreground sm:max-w-[420px] sm:text-right">
              Nothing is published: the image is made on this hub. Paste it into a post, a chat or a
              slide.
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-2 px-5 py-3 sm:flex-row sm:items-center">
            <span className="w-10 shrink-0 text-[13px] font-medium">Link</span>
            {posted ? (
              <>
                <a
                  href={posted.url}
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 flex-1 truncate rounded-lg border border-border bg-background px-3 py-1.5 font-mono text-[13px] text-foreground hover:underline"
                >
                  {posted.url}
                </a>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => void copyLink()}>
                    {linkCopied ? <Icons.check /> : <Icons.copy />}
                    {linkCopied ? 'Copied' : 'Copy link'}
                  </Button>
                  <Button href={posted.url} target="_blank" rel="noreferrer" size="sm">
                    <Icons.ext />
                    Open
                  </Button>
                </div>
              </>
            ) : (
              <span
                className="min-w-0 flex-1 truncate rounded-lg border border-dashed border-border px-3 py-1.5 font-mono text-[13px] text-muted-foreground"
                title="The site picks the random id when the page is published"
              >
                {guessable ? (
                  <>
                    {origin}/s/<span className="italic">random-id</span>
                    <span className="ml-2 font-sans text-xs">(made when you publish)</span>
                  </>
                ) : (
                  <span className="font-sans">A random link on {site}, made when you publish</span>
                )}
              </span>
            )}
          </div>
          {posted ? (
            <div className="flex flex-col gap-3 border-t border-border/70 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-[13px] text-muted-foreground">
                Anyone with the link can see this page. It does not change when your usage does;
                delete it below to take it down. Post the card with it:
              </p>
              {imageActions}
            </div>
          ) : (
            <>
              <div className="max-h-[min(48vh,640px)] overflow-y-auto border-y border-border/70 bg-background">
                {shown ? (
                  tab === 'page' ? (
                    <div
                      className="pointer-events-none select-none"
                      aria-label="Preview of the share"
                    >
                      <UsageView data={shown} footer="Preview" />
                    </div>
                  ) : (
                    <pre
                      aria-label="The JSON that will be sent"
                      className="m-0 overflow-x-auto whitespace-pre p-4 font-mono text-xs leading-relaxed text-foreground"
                    >
                      {json}
                    </pre>
                  )
                ) : (
                  <div
                    className="grid h-48 place-items-center text-sm text-muted-foreground"
                    aria-busy={!error}
                  >
                    {error ? 'No preview.' : 'Building the preview…'}
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs text-muted-foreground sm:max-w-[640px]">
                  The page is public on {site}. It stores no personal information such as
                  repository, box or session names: only the numbers above, dates, agent and
                  provider names, your time zone, and the name you typed, if any.
                </p>
                <Button
                  type="button"
                  onClick={() => void submit()}
                  disabled={!valid || !shown || posting}
                >
                  <Icons.share />
                  {posting ? 'Publishing…' : 'Publish page'}
                </Button>
              </div>
            </>
          )}
        </>
      )}

      {error && (
        <p role="alert" className="px-5 pb-3 text-[13px] text-destructive">
          {error}
        </p>
      )}

      {past.length > 0 && (
        <div className="border-t border-border/70 px-5 py-4">
          <div className="text-[13px] font-medium">Shared from this hub</div>
          <ul className="mt-2 divide-y divide-border/70">
            {past.map((s) => (
              <li key={s.id} className="flex min-w-0 items-center gap-3 py-2 text-sm">
                <span className="w-24 shrink-0 font-mono text-xs text-muted-foreground">
                  {day(s.createdAt)}
                </span>
                {s.url ? (
                  <a
                    href={s.url}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 flex-1 truncate font-mono text-[13px] hover:underline"
                  >
                    {s.url}
                  </a>
                ) : (
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-muted-foreground">
                    {s.id} on {host(s.origin)}
                  </span>
                )}
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={deleting !== null}
                  onClick={() => void remove(s.id)}
                  aria-label={`Delete share ${s.id}`}
                >
                  <Icons.trash />
                  {deleting === s.id ? 'Deleting…' : armed === s.id ? 'Delete for good?' : 'Delete'}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <DialogFooter className="sm:hidden">
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
