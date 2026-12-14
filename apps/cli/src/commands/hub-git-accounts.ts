/**
 * `agentbox hub git-account add|ls|rm` — per-owner GitHub accounts on a
 * control-box hub (docs/hub-git-accounts-plan.md). A thin client of
 * `/api/v1/settings/git-accounts`: the hub checks and stores the token, and
 * its git/gh spawns pick it for every repo of the owners it lists.
 *
 * A token reaches the hub three ways, never on argv:
 *   - default: the hub runs GitHub's device sign-in; this prints the code and
 *     link (it never opens a browser) and waits;
 *   - `--token-stdin`: a pasted classic or fine-grained token;
 *   - `--gh-user <login>`: a login in THIS PC's `gh`, after showing what will
 *     be sent where and asking (no flag skips that prompt). The login and
 *     scopes are read from GitHub here, so the token leaves only on a yes.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { Command } from 'commander';
import { confirm, isCancel, log, note, password } from '@clack/prompts';
import { execa } from 'execa';
import type {
  HubApiClient,
  HubApiGitAccount,
  HubApiGitAccountAddResult,
} from '../control-plane/hub-api-client.js';
import { HubApiError } from '../control-plane/hub-api-client.js';
import { withHubClient } from '../control-plane/with-hub.js';
import {
  overbroadScopes,
  resolveTokenLogin,
  resolveTokenScopes,
} from '../control-plane/host-git-token.js';

const collect = (v: string, acc: string[]): string[] => [...acc, ...v.split(',')];

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

function printResult(r: HubApiGitAccountAddResult): void {
  const a = r.account;
  log.success(
    `@${a.login} on ${a.host} now serves ${a.owners.join(', ')}` +
      (r.moved.length > 0
        ? ` (moved ${r.moved.map((m) => `${m.owner} from @${m.from}`).join(', ')})`
        : ''),
  );
  for (const w of r.warnings) log.warn(w);
}

async function deviceSignIn(
  client: HubApiClient,
  body: { host: string; owners: string[]; replace: boolean },
): Promise<void> {
  let v = await client.startGitAccountLogin(body);
  const session = v.session;
  let cancelled = false;
  const onSigint = (): void => {
    cancelled = true;
  };
  process.once('SIGINT', onSigint);
  try {
    let shown = false;
    for (;;) {
      if (!shown && v.state === 'waiting' && v.userCode) {
        note(
          `Open ${v.url ?? `https://${body.host}/login/device`} in any browser,\n` +
            `sign in as the account that owns ${body.owners.join(', ')},\n` +
            `and enter the code: ${v.userCode}\n\n` +
            `The code expires at ${new Date(v.expiresAt).toLocaleTimeString()}.`,
          'GitHub sign-in (on the hub)',
        );
        log.info('Waiting for the approval (Ctrl-C cancels)...');
        shown = true;
      }
      if (v.state === 'done' && v.result) {
        printResult(v.result);
        return;
      }
      if (v.state === 'error' || v.state === 'cancelled') {
        log.error(v.error ?? `the sign-in was ${v.state}`);
        process.exitCode = 1;
        return;
      }
      if (cancelled) {
        await client.cancelGitAccountLogin(session).catch(() => undefined);
        log.warn('cancelled; nothing was stored.');
        process.exitCode = 1;
        return;
      }
      await delay(2_000);
      v = await client.getGitAccountLogin(session);
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

async function tokenFromGhUser(host: string, login: string): Promise<string | null> {
  const r = await execa('gh', ['auth', 'token', '--hostname', host, '--user', login], {
    reject: false,
    timeout: 15_000,
  }).catch(() => null);
  const token = (r?.stdout ?? '').trim();
  if (!r || r.exitCode !== 0 || token.length === 0) {
    log.error(
      `this PC's gh has no login @${login} on ${host} (\`gh auth status --hostname ${host}\` lists them).`,
    );
    return null;
  }
  return token;
}

const addSub = new Command('add')
  .description(
    'give the hub a GitHub account for the repos of some owners (default: a device sign-in run by the hub)',
  )
  .requiredOption(
    '--owner <owner>',
    'GitHub user or org whose repos use this account (repeatable)',
    collect,
    [],
  )
  .option('--host <host>', 'GitHub host (a GitHub Enterprise Server hostname)', 'github.com')
  .option('--token-stdin', 'read a classic or fine-grained token from stdin instead of signing in')
  .option('--gh-user <login>', "send this PC's `gh` token for <login> (asks first)")
  .option('--replace', 'move owners another account already serves to this one')
  .action(
    async (opts: {
      owner: string[];
      host: string;
      tokenStdin?: boolean;
      ghUser?: string;
      replace?: boolean;
    }) => {
      const owners = opts.owner.map((o) => o.trim()).filter((o) => o.length > 0);
      if (owners.length === 0) {
        log.error('name at least one --owner');
        process.exitCode = 4;
        return;
      }
      if (opts.tokenStdin && opts.ghUser) {
        log.error('use one of --token-stdin and --gh-user');
        process.exitCode = 4;
        return;
      }
      const host = opts.host.trim().toLowerCase();
      const replace = opts.replace === true;
      await withHubClient({}, async (client) => {
        if (opts.tokenStdin) {
          const token = process.stdin.isTTY
            ? await password({ message: `GitHub token for ${owners.join(', ')} on ${host}` })
            : await readStdin();
          if (isCancel(token) || typeof token !== 'string' || token.trim().length === 0) {
            log.error('no token read from stdin');
            process.exitCode = 4;
            return;
          }
          printResult(
            await client.addGitAccount({
              host,
              owners,
              token: token.trim(),
              source: 'token',
              replace,
            }),
          );
          return;
        }
        if (opts.ghUser) {
          // A keyring token leaves this PC only after the user saw what and where.
          if (!process.stdin.isTTY || !process.stdout.isTTY) {
            log.error(
              '--gh-user sends a token from this PC and always asks first, so it needs a terminal. ' +
                'In a script, pipe a token to --token-stdin instead.',
            );
            process.exitCode = 4;
            return;
          }
          const token = await tokenFromGhUser(host, opts.ghUser);
          if (!token) {
            process.exitCode = 1;
            return;
          }
          // Resolved here, straight from GitHub: the token must not reach the
          // hub before the user said yes. The hub checks repo access on save.
          const [login, scopes] = await Promise.all([
            resolveTokenLogin(token, host),
            resolveTokenScopes(token, host),
          ]);
          if (!login) {
            log.error(`${host} did not accept gh's token for @${opts.ghUser}; nothing was sent.`);
            process.exitCode = 1;
            return;
          }
          const wide = overbroadScopes(scopes);
          note(
            [
              `Account: @${login} on ${host}`,
              scopes.length > 0
                ? `Scopes: ${scopes.join(', ')}`
                : 'Scopes: none reported (fine-grained token)',
              ...(wide.length > 0
                ? [`Warning: the token carries ${wide.join(', ')}, far more than the hub needs.`]
                : []),
              ...(login.toLowerCase() !== opts.ghUser.toLowerCase()
                ? [`Note: gh's token for @${opts.ghUser} resolves to @${login}.`]
                : []),
              `Owners: ${owners.join(', ')}`,
              `Destination: the hub at ${client.url}`,
              'The hub will hold this token and use it for these owners.',
            ].join('\n'),
            'Send a GitHub token to the hub',
          );
          const ok = await confirm({ message: `Send @${login}'s token to the hub?` });
          if (isCancel(ok) || !ok) {
            log.warn('cancelled; nothing was sent.');
            process.exitCode = 1;
            return;
          }
          printResult(
            await client.addGitAccount({ host, owners, token, source: 'gh-user', replace }),
          );
          return;
        }
        await deviceSignIn(client, { host, owners, replace });
      });
    },
  );

function since(iso: string): string {
  const d = Date.parse(iso);
  return Number.isFinite(d) ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '-';
}

function printTable(accounts: HubApiGitAccount[]): void {
  const rows = accounts.map((a) => [
    a.host,
    `@${a.login}`,
    a.owners.join(','),
    a.source,
    since(a.addedAt),
    a.lastCheck ? `${since(a.lastCheck.at)} ${a.lastCheck.ok ? 'ok' : 'warn'}` : '-',
  ]);
  const head = ['HOST', 'LOGIN', 'OWNERS', 'SOURCE', 'ADDED', 'LAST CHECK'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]): string =>
    cells
      .map((c, i) => c.padEnd(widths[i]!))
      .join('  ')
      .trimEnd();
  process.stdout.write(`${line(head)}\n${rows.map(line).join('\n')}\n`);
}

const lsSub = new Command('ls')
  .alias('list')
  .description("list the hub's per-owner GitHub accounts (never the tokens)")
  .option('--json', 'print JSON')
  .action(async (opts: { json?: boolean }) => {
    await withHubClient({}, async (client) => {
      const list = await client.listGitAccounts();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
        return;
      }
      if (!list.available) {
        log.info(list.reason ?? 'GitHub accounts are not available on this hub.');
        return;
      }
      if (list.accounts.length === 0) {
        log.info(
          'No accounts. Add one with `agentbox hub git-account add --owner <owner>`. ' +
            "On a hub without users every repo uses the hub's default GitHub token.",
        );
        return;
      }
      printTable(list.accounts);
    });
  });

const rmSub = new Command('rm')
  .alias('remove')
  .description('remove a GitHub account from the hub, or only one of its owners')
  .argument('[login]', 'the account login (optional with --owner)')
  .option('--owner <owner>', 'remove only this owner (the account goes with its last owner)')
  .option('--host <host>', 'GitHub host', 'github.com')
  .action(async (login: string | undefined, opts: { owner?: string; host: string }) => {
    const host = opts.host.trim().toLowerCase();
    const owner = opts.owner?.trim().toLowerCase();
    if (!login && !owner) {
      log.error('name the account login, or --owner');
      process.exitCode = 4;
      return;
    }
    await withHubClient({}, async (client) => {
      let target = login?.replace(/^@/, '');
      if (!target) {
        const list = await client.listGitAccounts();
        target = list.accounts.find((a) => a.host === host && a.owners.includes(owner!))?.login;
        if (!target) {
          log.error(`no account on ${host} serves ${owner}`);
          process.exitCode = 2;
          return;
        }
      }
      try {
        const r = await client.removeGitAccount(host, target, owner);
        log.success(
          r.accountRemoved
            ? `removed @${r.login} on ${r.host}; ${r.owners.join(', ')} no longer use it`
            : `@${r.login} no longer serves ${r.owners.join(', ')} (it keeps its other owners)`,
        );
      } catch (e) {
        if (e instanceof HubApiError && e.code === 'not_found') {
          log.error(e.message);
          process.exitCode = 2;
          return;
        }
        throw e;
      }
    });
  });

export const hubGitAccountCommand = new Command('git-account')
  .alias('git-accounts')
  .description(
    'GitHub accounts per repo owner on a control-box hub (clone, push and gh for repos the default token cannot read)',
  )
  .addCommand(addSub)
  .addCommand(lsSub)
  .addCommand(rmSub);
