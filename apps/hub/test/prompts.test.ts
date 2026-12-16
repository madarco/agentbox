import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// The real global config must not decide these tests: bench.share reads as unset.
vi.mock('@agentbox/config', () => ({
  loadGlobalConfigValues: async () => ({}),
  setConfigValue: async () => ({}),
}));

const { BENCH_DELAY_MS, STAR_DELAY_MS, answerStar, duePrompts, promptsFor } =
  await import('../app/(system)/lib/prompts');

const facts = {
  now: 0,
  firstSeenAt: 0,
  starSettled: false,
  benchSettled: false,
  canManage: true,
};

describe('duePrompts', () => {
  it('asks to star 30 minutes in, until it is answered', () => {
    expect(duePrompts({ ...facts, now: STAR_DELAY_MS - 1 }).star).toBe(false);
    expect(duePrompts({ ...facts, now: STAR_DELAY_MS }).star).toBe(true);
    expect(duePrompts({ ...facts, now: STAR_DELAY_MS, starSettled: true }).star).toBe(false);
  });

  it('offers the benchmark a day in, only once the star is not showing', () => {
    expect(duePrompts({ ...facts, now: BENCH_DELAY_MS })).toEqual({ star: true, bench: false });
    expect(duePrompts({ ...facts, now: BENCH_DELAY_MS, starSettled: true })).toEqual({
      star: false,
      bench: true,
    });
    expect(duePrompts({ ...facts, now: BENCH_DELAY_MS - 1, starSettled: true }).bench).toBe(false);
  });

  it('never offers the benchmark once set', () => {
    const due = { ...facts, now: BENCH_DELAY_MS, starSettled: true };
    expect(duePrompts({ ...due, benchSettled: true }).bench).toBe(false);
  });

  it('shows neither to a member, whose role cannot answer them', () => {
    expect(duePrompts({ ...facts, now: BENCH_DELAY_MS, canManage: false })).toEqual({
      star: false,
      bench: false,
    });
    expect(
      duePrompts({ ...facts, now: BENCH_DELAY_MS, starSettled: true, canManage: false }).bench,
    ).toBe(false);
  });
});

describe('star state on disk', () => {
  it('starts the clock on the first read and asks once it has run long enough', async () => {
    const home = await mkdtemp(join(tmpdir(), 'prompts-'));
    expect(await promptsFor(true, home, 1_000)).toEqual({ star: false, bench: false });
    const clock = JSON.parse(await readFile(join(home, '.agentbox/hub/prompts.json'), 'utf8'));
    expect(clock.firstSeenAt).toBe(1_000);
    expect((await promptsFor(true, home, 1_000 + STAR_DELAY_MS)).star).toBe(true);
  });

  it("reads the CLI's answer and keeps its install count when answering", async () => {
    const home = await mkdtemp(join(tmpdir(), 'prompts-'));
    await mkdir(join(home, '.agentbox'), { recursive: true });
    const file = join(home, '.agentbox/star-prompt.json');
    await writeFile(
      file,
      JSON.stringify({ version: 1, installCount: 2, starred: false, answered: false }),
    );
    expect((await promptsFor(true, home, STAR_DELAY_MS * 2)).star).toBe(false); // clock starts now
    expect((await promptsFor(true, home, STAR_DELAY_MS * 3)).star).toBe(true);
    await answerStar(home);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      installCount: 2,
      starred: false,
      answered: true,
    });
    expect((await promptsFor(true, home, STAR_DELAY_MS * 3)).star).toBe(false);
  });
});
