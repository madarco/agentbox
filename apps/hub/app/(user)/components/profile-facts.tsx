// What a person's boxes carry to git and GitHub, as one line each: the commit
// identity and the GitHub link of `GET /users/{id}/profile`. Shared by the
// Running as card and the member page.

import type { MemberProfile } from '@agentbox/hub-api';

const muted = 'text-muted-foreground';

/** Where the profile identity comes from, as the line names it. */
const SOURCE: Record<string, string> = {
  'owner-profile': 'profile',
  'owner-github': 'name and GitHub noreply address',
};

/**
 * The owner's git identity: what a box of theirs commits as when someone else
 * created it, or it was created from the web. A box the owner creates from
 * their own PC commits as that PC's git config instead, and the hub does not
 * record which one a box got, so this never claims to know a box's identity.
 * `who` is "you" or the person's first name.
 */
export function CommitsAs({
  profile,
  error,
  who,
}: {
  profile: MemberProfile | null;
  error?: string | null;
  who: string;
}) {
  if (!profile) return <span className={muted}>{error ? 'Unavailable' : 'Loading…'}</span>;
  if (profile.unavailable?.includes('gitIdentity')) {
    return <span className={muted}>Unavailable right now</span>;
  }
  const you = who === 'you';
  const ownPc = `${you ? 'Boxes you create' : `Boxes ${who} creates`} from ${you ? 'your' : 'their'} own PC commit as that PC's git config.`;
  const id = profile.gitIdentity;
  if (!id) {
    return (
      <span className="block">
        <span className="text-[var(--amber-ink)]">
          {you
            ? 'Not set: a box created for you by someone else, or from the web, fails until you set one in your profile.'
            : `Not set: a box created for ${who} by someone else, or from the web, fails until they set one in their profile.`}
        </span>
        <span className={`block text-[11.5px] ${muted}`}>{ownPc}</span>
      </span>
    );
  }
  const from = SOURCE[id.source];
  return (
    <span className="block">
      <span className="block truncate" title={`${id.name} <${id.email}>`}>
        {id.name} <span className={`font-mono text-[11.5px] ${muted}`}>&lt;{id.email}&gt;</span>
      </span>
      <span className={`block text-[11.5px] ${muted}`}>
        {from ? `From ${you ? 'your' : 'their'} ${from}. ` : ''}
        {ownPc}
      </span>
    </span>
  );
}

export function GitHubAs({
  profile,
  error,
  who,
}: {
  profile: MemberProfile | null;
  error?: string | null;
  who: string;
}) {
  if (!profile) return <span className={muted}>{error ? 'Unavailable' : 'Loading…'}</span>;
  if (profile.unavailable?.includes('github')) {
    return <span className={muted}>Unavailable right now</span>;
  }
  const gh = profile.github;
  if (gh.linked && gh.login) {
    return (
      <span>
        <span className="font-mono">@{gh.login}</span>
        {gh.needsReauth ? (
          <span className="text-[var(--amber-ink)]"> · link expired, PRs open as the App</span>
        ) : (
          <span className={muted}> · PRs open as {who === 'you' ? 'you' : 'them'}</span>
        )}
      </span>
    );
  }
  if (!gh.configured) return <span className={muted}>The hub&apos;s own GitHub access</span>;
  return <span className={muted}>Not linked: PRs open as the App, naming {who}</span>;
}
