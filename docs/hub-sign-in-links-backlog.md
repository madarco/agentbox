# One-time sign-in links: backlog

> Part of the AgentBox docs. Start at [CLAUDE.md](../CLAUDE.md). The feature and how to test with
> it: [`hub-testing.md`](./hub-testing.md#signing-in-as-each-person-sign-in-links-for-agents). The
> code: `apps/hub/lib/sign-in-links.ts`.

Open items from the review of PR #641, deliberately left out of it.

## 1. Log the client address on every outcome

Each use line names the link's fingerprint, the member and the browser's user agent, but not the
address it came from, and a refusal line (unknown, expired, already used, refused by the sign-in
rules) names no browser at all. The session row of a successful use has the address; a refusal
leaves no row. Log the address the rate limiter keys on (`SOURCE_IP_HEADER`, stamped by server.ts)
on every outcome, success and refusal alike, so a tester or an owner can tell who spent or tried a
link.

Also log a line when the link's user no longer exists (`findUserById` returns null after the
consume, `sign-in-links.ts`, the `if (!user)` right after the record check). Today that path
redirects to `link-invalid` silently, unlike every other refusal.

## 2. `findMember` ignores the request's organization

`findMember` accepts anyone with a membership row in ANY organization, and the procedure does not
pass `context.organizationId`. Correct today: a hub has exactly one organization (the
hub-orgs plan, day 0). If a hub ever holds several, pin the lookup to the organization the request
acts in, so an owner of one organization cannot mint a link for a member of another.

## 3. A hand edit of the config does not stamp

`config set` and `hub deploy`/`hub update --sign-in-links` write `hub.signInLinksSince` with
`hub.signInLinks`, and the hub ends every pending link when that stamp changes. A hand edit of
`config.yaml` that flips only `hub.signInLinks` leaves the stamp alone. Turning it off still
refuses every link at once (and deletes them on the next request), but an off-then-on edit with no
request in between keeps the links minted before. A restart always ends them. If that matters,
compare the config file's mtime as well, accepting that any unrelated edit then ends pending links.
