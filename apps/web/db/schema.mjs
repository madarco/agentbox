// Usage shares (agent-box.sh/s/<id>) and the sandbox benchmark (agent-box.sh/bench).
//
// SHARE_DDL is applied lazily by the app on first use, so it only ever creates.
// SHARE_MIGRATION is `pnpm db:migrate`, run once by hand at setup: it also replaces
// the first version's handle-keyed tables (`handles` + `shares(handle, n)`). It locks
// the old table before checking it, so a write from an old deployment can't land
// between the check and the drop, and it refuses a table that still holds rows.
// Both are idempotent. Sent as one simple query, so it runs as one implicit
// transaction and the lock holds until the new table exists.
export const SHARE_DDL = `
CREATE TABLE IF NOT EXISTS shares (
  id text PRIMARY KEY,
  snapshot jsonb,
  delete_hash text NOT NULL,
  ip_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS shares_ip_created ON shares (ip_hash, created_at);
`;

// The anonymous sandbox benchmark (agent-box.sh/bench, docs/sandbox-benchmark-plan.md
// Phases 5, 6 and 6b). Dates are days, never times, so rows cannot be lined up
// by arrival. `bench_submitters` holds each id's delete-secret hash (a tombstone
// once deleted); `bench_submissions` the parsed day a submitter sent, with the
// sender's IP hash under that day's key (`ip_hash`, it rotates with the data
// day, so two days of one hub cannot be joined by it); `bench_posts` the
// rate-limit log (hashed under a key that rotates daily, purged after an hour);
// `bench_rollup` each day's merged cells, updated by delta, with each
// contributor's id and IP hash (the page counts both against its threshold).
// `bench_lab_runs` holds the lab runs our own hub posts to /api/bench/lab
// (docs/bench-lab-plan.md Phase 3), one row per run, replaced on a re-post: no
// submitter, no IP hash, never in the rollup. `bench_lab_posts` is its rate-limit
// log per token slot (`current` / `next`, never the token or its hash).
export const BENCH_DDL = `
CREATE TABLE IF NOT EXISTS bench_submitters (
  id text PRIMARY KEY,
  secret_hash text NOT NULL,
  created_on date NOT NULL DEFAULT current_date,
  deleted_on date
);
CREATE TABLE IF NOT EXISTS bench_submissions (
  submitter text NOT NULL REFERENCES bench_submitters (id),
  day date NOT NULL,
  data jsonb NOT NULL,
  contrib jsonb NOT NULL,
  ip_hash text NOT NULL,
  received_on date NOT NULL DEFAULT current_date,
  PRIMARY KEY (submitter, day)
);
CREATE INDEX IF NOT EXISTS bench_submissions_day ON bench_submissions (day);
CREATE TABLE IF NOT EXISTS bench_posts (
  ip_hash text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bench_posts_ip_at ON bench_posts (ip_hash, at);
CREATE TABLE IF NOT EXISTS bench_rollup (
  day date NOT NULL,
  section text NOT NULL,
  key text NOT NULL,
  contributors jsonb NOT NULL,
  parts jsonb NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (day, section, key)
);
CREATE TABLE IF NOT EXISTS bench_ip_cells (
  day date NOT NULL,
  ip_hash text NOT NULL,
  submitter text NOT NULL,
  cell text NOT NULL,
  PRIMARY KEY (day, ip_hash, submitter, cell)
);
CREATE TABLE IF NOT EXISTS bench_lab_runs (
  run_id text PRIMARY KEY,
  day date NOT NULL,
  data jsonb NOT NULL,
  received_on date NOT NULL DEFAULT current_date
);
CREATE INDEX IF NOT EXISTS bench_lab_runs_day ON bench_lab_runs (day);
CREATE TABLE IF NOT EXISTS bench_lab_posts (
  token text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bench_lab_posts_token_at ON bench_lab_posts (token, at);
`;

// Earlier bench table shapes (PR #545 before its reviews: timestamps and a
// submitter list, then cells without per-hub parts) were never in production;
// the migration drops them when empty and refuses when not.
export const BENCH_MIGRATION = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'bench_submitters'
      AND column_name = 'created_at'
  ) OR (
    EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = 'bench_rollup'
    ) AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'bench_rollup'
        AND column_name = 'parts'
    )
  ) THEN
    LOCK TABLE bench_submitters, bench_submissions, bench_rollup IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM bench_submissions) THEN
      RAISE EXCEPTION 'bench_submissions still has rows of the first bench schema: migrate them by hand';
    END IF;
    DROP TABLE IF EXISTS bench_ip_cells;
    DROP TABLE bench_rollup, bench_submissions, bench_posts, bench_submitters;
  END IF;
END $$;
${BENCH_DDL}`;

export const SHARE_MIGRATION = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'shares' AND column_name = 'handle'
  ) THEN
    LOCK TABLE shares IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM shares) THEN
      RAISE EXCEPTION 'shares still has handle-keyed rows: migrate them by hand';
    END IF;
    DROP TABLE shares;
  END IF;
  DROP TABLE IF EXISTS handles;
END $$;
${SHARE_DDL}
${BENCH_MIGRATION}`;
