// Per-turn throughput and model API errors (docs/sandbox-benchmark-plan.md,
// Phase 3), in the hub's history database. The history repo writes them with
// the rest of a frame's projection; the perf repo reads and prunes them. Both
// run this, so whichever opens first creates the tables. Numbers, model ids,
// placement and a category only: no text, paths or project names.
export const PERF_TURNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS perf_turns (
  session_key TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  file_id INTEGER NOT NULL,
  box_id TEXT,
  agent TEXT NOT NULL,
  model TEXT,
  provider TEXT,
  size TEXT,
  location TEXT,
  output_tokens INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  ttft_ms INTEGER,
  minute INTEGER NOT NULL,
  PRIMARY KEY (session_key, turn_id)
);
CREATE INDEX IF NOT EXISTS perf_turns_start ON perf_turns(start_ms);
CREATE INDEX IF NOT EXISTS perf_turns_box ON perf_turns(box_id, start_ms);
CREATE INDEX IF NOT EXISTS perf_turns_file ON perf_turns(file_id);
CREATE TABLE IF NOT EXISTS perf_api_errors (
  file_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  session_key TEXT NOT NULL,
  box_id TEXT,
  agent TEXT NOT NULL,
  model TEXT,
  provider TEXT,
  size TEXT,
  location TEXT,
  category TEXT NOT NULL,
  fatal INTEGER NOT NULL,
  status INTEGER,
  ts_ms INTEGER NOT NULL,
  minute INTEGER NOT NULL,
  PRIMARY KEY (file_id, at)
);
CREATE INDEX IF NOT EXISTS perf_api_errors_ts ON perf_api_errors(ts_ms);
CREATE INDEX IF NOT EXISTS perf_api_errors_session ON perf_api_errors(session_key);
`;
