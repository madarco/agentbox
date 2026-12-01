import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_ORGANIZATION_ID, DEFAULT_TEAM_ID } from '../src/tenant.js';
import { ensureTenantColumns } from '../src/tenant-columns.js';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite',
) as typeof import('node:sqlite');

/** An "old" database: two populated tables, no tenant columns. */
function populate(path: string, rows: number): void {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE things (id INTEGER PRIMARY KEY, name TEXT NOT NULL, UNIQUE (name));
           CREATE TABLE pairs (a TEXT, b TEXT, PRIMARY KEY (a, b));`);
  const ins = db.prepare('INSERT INTO things (name) VALUES (?)');
  const pair = db.prepare('INSERT INTO pairs (a, b) VALUES (?, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < rows; i++) {
    ins.run(`n${String(i)}`);
    pair.run(`a${String(i)}`, 'b');
  }
  db.exec('COMMIT');
  db.close();
}

function columnsOf(db: InstanceType<typeof DatabaseSync>, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

describe('ensureTenantColumns', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tenant-cols-'));
    path = join(dir, 'old.db');
    populate(path, 1000);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds both columns and the index; existing rows read as the default tenant', () => {
    const db = new DatabaseSync(path);
    expect(ensureTenantColumns(db, ['things', 'pairs'])).toEqual(['things', 'pairs']);
    expect(columnsOf(db, 'things')).toEqual(['id', 'name', 'organization_id', 'team_id']);
    const counts = db
      .prepare('SELECT organization_id AS o, team_id AS t, COUNT(*) AS n FROM things GROUP BY 1, 2')
      .all();
    expect(counts).toEqual([{ o: DEFAULT_ORGANIZATION_ID, t: DEFAULT_TEAM_ID, n: 1000 }]);
    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%_org'")
      .all();
    expect(idx.map((r) => (r as { name: string }).name).sort()).toEqual([
      'pairs_org',
      'things_org',
    ]);
    db.close();
  });

  it('is idempotent, and a second run does not touch the schema', () => {
    const db = new DatabaseSync(path);
    ensureTenantColumns(db, ['things']);
    const before = db.prepare('PRAGMA schema_version').get();
    expect(ensureTenantColumns(db, ['things'])).toEqual([]);
    expect(db.prepare('PRAGMA schema_version').get()).toEqual(before);
    db.close();
  });

  it('skips the index when asked, and adds it on a later run that wants it', () => {
    const db = new DatabaseSync(path);
    ensureTenantColumns(db, ['things'], { index: false });
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'things_org'").all()).toEqual([]);
    expect(ensureTenantColumns(db, ['things'])).toEqual(['things']);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'things_org'").all()).toHaveLength(
      1,
    );
    db.close();
  });

  it('an INSERT that names neither column gets the default tenant; NOT NULL holds', () => {
    const db = new DatabaseSync(path);
    ensureTenantColumns(db, ['things']);
    db.prepare("INSERT INTO things (name) VALUES ('later')").run();
    expect(
      db.prepare("SELECT organization_id, team_id FROM things WHERE name = 'later'").get(),
    ).toEqual({ organization_id: DEFAULT_ORGANIZATION_ID, team_id: DEFAULT_TEAM_ID });
    expect(() =>
      db.prepare("INSERT INTO things (name, organization_id) VALUES ('x', NULL)").run(),
    ).toThrow(/NOT NULL/);
    // A team is optional.
    db.prepare("INSERT INTO things (name, team_id) VALUES ('y', NULL)").run();
    db.close();
  });

  it('leaves a missing table alone and rejects a non-identifier', () => {
    const db = new DatabaseSync(path);
    expect(ensureTenantColumns(db, ['absent'])).toEqual([]);
    expect(() => ensureTenantColumns(db, ['things; DROP TABLE things'])).toThrow(/table name/);
    db.close();
  });

  it('rolls back every table when one step fails', () => {
    const db = new DatabaseSync(path);
    // A view holding the index's name makes the last step fail.
    db.exec('CREATE VIEW pairs_org AS SELECT 1');
    expect(() => ensureTenantColumns(db, ['things', 'pairs'])).toThrow();
    expect(columnsOf(db, 'things')).toEqual(['id', 'name']);
    db.close();
  });

  // registerHooks (Node >= 22.15) loads the TypeScript source in the child.
  const hooks =
    typeof (createRequire(import.meta.url)('node:module') as { registerHooks?: unknown })
      .registerHooks === 'function';

  it.runIf(hooks)('several processes opening the file at once all succeed, once', async () => {
    const coreSrc = join(import.meta.dirname, '..', 'src', 'tenant-columns.ts');
    // The source imports './tenant.js'; under type stripping only the .ts exists.
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      require('node:module').registerHooks({
        resolve(spec, ctx, next) {
          try { return next(spec, ctx); } catch (e) {
            if (spec.endsWith('.js')) return next(spec.slice(0, -3) + '.ts', ctx);
            throw e;
          }
        },
      });
      import(${JSON.stringify(coreSrc)}).then(({ ensureTenantColumns }) => {
        const db = new DatabaseSync(process.argv[1]);
        db.exec('PRAGMA busy_timeout = 10000');
        const changed = ensureTenantColumns(db, ['things', 'pairs']);
        process.stdout.write(JSON.stringify(changed));
      });`;
    const runs = await Promise.all(
      [0, 1, 2, 3, 4, 5].map(
        () =>
          new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
            const p = spawn(
              process.execPath,
              ['--experimental-strip-types', '--no-warnings', '-e', script, path],
              { stdio: ['ignore', 'pipe', 'pipe'] },
            );
            let out = '';
            let err = '';
            p.stdout.on('data', (d: Buffer) => (out += d.toString()));
            p.stderr.on('data', (d: Buffer) => (err += d.toString()));
            p.on('close', (code) => resolve({ code, out, err }));
          }),
      ),
    );
    for (const r of runs) expect(r, r.err).toMatchObject({ code: 0 });
    // Exactly one process did the work; the others found it done.
    const changed = runs.map((r) => JSON.parse(r.out) as string[]);
    expect(changed.filter((c) => c.length > 0)).toEqual([['things', 'pairs']]);
    const db = new DatabaseSync(path);
    expect(columnsOf(db, 'pairs')).toEqual(['a', 'b', 'organization_id', 'team_id']);
    db.close();
  });
});
