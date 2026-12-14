/**
 * `agentbox instructions` — your own box instructions: Markdown appended to the
 * system prompt of every agent in every box you own (claude's
 * `/etc/claude-code/CLAUDE.md`, codex's `developer_instructions`, opencode's
 * `instructions`, a pi extension, openclaw's box facts), under
 * `## Your own instructions`, after the provider's text.
 *
 * Kept by the hub that builds the boxes (the configured control box, else this
 * computer's hub), so every surface goes through its `/api/v1`. New boxes get
 * it at create; `apply` writes it into a box that is already running.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { log } from '@clack/prompts';
import { BOX_INSTRUCTIONS_MAX_BYTES, checkBoxInstructions } from '@agentbox/core';
import type { BoxInstructionsView } from '@agentbox/hub-api';
import { withHubClient, type WithHubOptions } from '../control-plane/with-hub.js';
import type { HubApiClient } from '../control-plane/hub-api-client.js';

interface HubOpts {
  local?: boolean;
}

const hubOf = (o: HubOpts): WithHubOptions => (o.local ? { preferLocal: true } : {});
const LOCAL_FLAG = "use this computer's hub even when a control box is configured";

function fail(msg: string): void {
  log.error(msg);
  process.exitCode = 1;
}

function whose(v: BoxInstructionsView): string {
  return v.scope === 'hub' ? 'this hub' : 'you';
}

function saved(v: BoxInstructionsView): void {
  if (v.text === null) {
    log.success('Cleared. New boxes get no instructions of yours.');
    return;
  }
  const bytes = Buffer.byteLength(v.text, 'utf8');
  log.success(
    `Saved (${String(bytes)} of ${String(v.maxBytes)} bytes). New boxes ${whose(v) === 'you' ? 'you own ' : ''}get them at create; for a running box: agentbox instructions apply <box>`,
  );
}

/** Read `-` (stdin) or a file, checked like the hub checks it. */
function readSource(src: string): string | null {
  const raw = src === '-' ? readFileSync(0, 'utf8') : readFileSync(src, 'utf8');
  const checked = checkBoxInstructions(raw);
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

/** Open the text in $VISUAL / $EDITOR; null when the editor failed. */
function editInEditor(current: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), 'agentbox-instructions-'));
  const file = join(dir, 'box-instructions.md');
  try {
    writeFileSync(file, current.length > 0 ? `${current}\n` : '', { mode: 0o600 });
    const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
    // Through a shell, so an editor with arguments (`code --wait`) works.
    const r = spawnSync('/bin/sh', ['-c', `${editor} "$1"`, 'sh', file], { stdio: 'inherit' });
    if (r.status !== 0) return null;
    return readFileSync(file, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function resolveBoxId(client: HubApiClient, ref: string): Promise<string | null> {
  const matches = await client.resolveBox(ref);
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length === 0) fail(`no box matches '${ref}' on the hub`);
  else
    fail(
      `'${ref}' matches ${String(matches.length)} boxes; use a longer id prefix or the full name`,
    );
  return null;
}

const showCommand = new Command('show')
  .description('Print your box instructions')
  .option('--local', LOCAL_FLAG)
  .action(async (o: HubOpts) => {
    await withHubClient(hubOf(o), async (client) => {
      const v = await client.boxInstructions();
      if (v.text === null) {
        log.info('No box instructions set. Add some with: agentbox instructions edit');
        return;
      }
      process.stdout.write(`${v.text}\n`);
    });
  });

const editCommand = new Command('edit')
  .description('Edit your box instructions in $EDITOR')
  .option('--local', LOCAL_FLAG)
  .action(async (o: HubOpts) => {
    if (!process.stdin.isTTY) {
      fail('edit needs a terminal; use: agentbox instructions set <file|->');
      return;
    }
    await withHubClient(hubOf(o), async (client) => {
      const current = (await client.boxInstructions()).text ?? '';
      const edited = editInEditor(current);
      if (edited === null) {
        fail('the editor did not exit cleanly; nothing was saved');
        return;
      }
      const checked = checkBoxInstructions(edited);
      if (!checked.ok) {
        fail(`${checked.error}; nothing was saved`);
        return;
      }
      if ((checked.value ?? '') === current) {
        log.info('No change.');
        return;
      }
      saved(await client.setBoxInstructions(checked.value));
    });
  });

const setCommand = new Command('set')
  .description('Replace your box instructions with a file, or stdin with -')
  .argument('<file>', 'a Markdown file, or - for stdin')
  .option('--local', LOCAL_FLAG)
  .action(async (src: string, o: HubOpts) => {
    let text: string | null;
    try {
      text = readSource(src);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      return;
    }
    await withHubClient(hubOf(o), async (client) => {
      saved(await client.setBoxInstructions(text));
    });
  });

const clearCommand = new Command('clear')
  .description('Remove your box instructions')
  .option('--local', LOCAL_FLAG)
  .action(async (o: HubOpts) => {
    await withHubClient(hubOf(o), async (client) => {
      saved(await client.setBoxInstructions(null));
    });
  });

const applyCommand = new Command('apply')
  .description("Write each box owner's current instructions into running boxes")
  .argument('<boxes...>', 'box names or id prefixes')
  .option('--local', LOCAL_FLAG)
  .action(async (refs: string[], o: HubOpts) => {
    await withHubClient(hubOf(o), async (client) => {
      for (const ref of refs) {
        const id = await resolveBoxId(client, ref);
        if (!id) continue;
        try {
          const r = await client.applyBoxInstructions(id);
          if (r.status === 'not-running') {
            log.warn(`${ref}: not running; start it and apply again`);
          } else {
            log.success(`${ref}: ${r.detail ?? 'applied'}`);
          }
        } catch (err) {
          fail(`${ref}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
  });

export const instructionsCommand = new Command('instructions')
  .description(
    `Your own box instructions: Markdown (at most ${String(BOX_INSTRUCTIONS_MAX_BYTES / 1024)} KiB) appended to the system prompt of every agent (claude, codex, opencode, pi, openclaw) in every box you own`,
  )
  .addCommand(showCommand)
  .addCommand(editCommand)
  .addCommand(setCommand)
  .addCommand(clearCommand)
  .addCommand(applyCommand);
