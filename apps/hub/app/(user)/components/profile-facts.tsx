// What a person's boxes carry to git and GitHub, as one line each: the commit
// identity and the GitHub link of `GET /users/{id}/profile`. Shared by the
// Running as card and the member page.

import type { MemberProfile } from '@agentbox/hub-api';

const muted = 'text-muted-foreground';

/** `who` is "you" or the person's first name. */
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
  const id = profile.gitIdentity;
  if (!id) {
    return (
      <span className="text-[var(--amber-ink)]">
        {who === 'you'
          ? 'None: new boxes for you fail until you set one in your profile'
          : `None: new boxes for ${who} fail until they set one in their profile`}
      </span>
    );
  }
  return (
    <span className="block truncate" title={`${id.name} <${id.email}>`}>
      {id.name} <span className={`font-mono text-[11.5px] ${muted}`}>&lt;{id.email}&gt;</span>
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
