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
// Phases 5 and 6). `bench_submitters` holds each submitter id's delete-secret hash
// (a tombstone once deleted); `bench_submissions` the parsed day a submitter sent
// (one row per submitter and day, replaced by a retry); `bench_posts` the rate-limit
// log by HMAC'd IP; `bench_rollup` each day's merged rows with the submitter ids
// that fed them, recomputed from `bench_submissions` whenever that day changes.
export const BENCH_DDL = `
CREATE TABLE IF NOT EXISTS bench_submitters (
  id text PRIMARY KEY,
  secret_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE TABLE IF NOT EXISTS bench_submissions (
  submitter text NOT NULL REFERENCES bench_submitters (id),
  day date NOT NULL,
  data jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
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
  submitters text[] NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (day, section, key)
);
`;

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
${BENCH_DDL}`;
