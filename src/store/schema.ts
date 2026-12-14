import { states } from "./states.js";

const stateList = states.map((s) => `'${s}'`).join(", ");

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  event_id    TEXT PRIMARY KEY,
  team_id     TEXT NOT NULL,
  type        TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id          TEXT NOT NULL,
  message_ts          TEXT NOT NULL,
  thread_ts           TEXT,
  author              TEXT NOT NULL,
  text                TEXT NOT NULL,
  state               TEXT NOT NULL CHECK (state IN (${stateList})),
  triage_json         TEXT,
  project             TEXT,
  kind                TEXT,
  issue_title         TEXT,
  issue_body          TEXT,
  proposal_ts         TEXT,
  approved_by         TEXT,
  creating_started_at INTEGER,
  issue_number        INTEGER,
  issue_url           TEXT,
  reply_ts            TEXT,
  attempts            INTEGER NOT NULL DEFAULT 0,
  last_error          TEXT,
  next_attempt_at     INTEGER,
  lease_until         INTEGER,
  create_attempts     INTEGER NOT NULL DEFAULT 0,
  reconcile_clean     INTEGER NOT NULL DEFAULT 0,
  last_reconcile_at   INTEGER,
  creator_login       TEXT,
  first_create_at     INTEGER,
  target_repo         TEXT,
  outages             INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  UNIQUE (channel_id, message_ts)
);
-- One row per operator action on a parked item: who, what, why, when.
CREATE TABLE IF NOT EXISTS audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  reason     TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state   TEXT NOT NULL,
  at         INTEGER NOT NULL
);
-- A reaction counts only on a bot proposal, found through this index.
CREATE UNIQUE INDEX IF NOT EXISTS items_proposal ON items (channel_id, proposal_ts) WHERE proposal_ts IS NOT NULL;
`;

// Columns added after the first release. `CREATE TABLE IF NOT EXISTS` leaves an older file as it was, so open() adds these.
export const LATER_COLUMNS: [string, string][] = [
  ["create_attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["reconcile_clean", "INTEGER NOT NULL DEFAULT 0"],
  ["last_reconcile_at", "INTEGER"],
  ["creator_login", "TEXT"],
  ["first_create_at", "INTEGER"],
  ["target_repo", "TEXT"],
  ["outages", "INTEGER NOT NULL DEFAULT 0"],
  ["clarify_ts", "TEXT"], // ts of the bot's open clarification post for a needs_info item; NULL once the author answers it
  ["followup_text", "TEXT"], // the original author's replies, oldest first, that re-run triage
  ["clarify_rounds", "INTEGER NOT NULL DEFAULT 0"], // clarification posts made: questions, then the closing note
  ["followup_count", "INTEGER NOT NULL DEFAULT 0"], // replies taken; a version, so a triage of older text cannot win
  ["delay_notice_at", "INTEGER"], // when the one "your report is delayed" notice was claimed; never posted twice
];

// Clarification: up to MAX_QUESTIONS questions, then one closing note. A thread whose closing note is out takes no more replies.
export const MAX_QUESTIONS = 2;
export const CLARIFY_CLOSED = MAX_QUESTIONS + 1;
export const MAX_FOLLOWUPS = 10; // replies stored per item, so a chatty thread cannot grow the row without bound
