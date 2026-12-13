import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { canTransition } from "../../src/store/states.js";
import { openStore, type Store } from "../../src/store/store.js";
import { msg, tempDbPath } from "./helpers.js";

function approvedItem(store: Store) {
  const r = store.ingest(msg());
  if (r.kind !== "new") throw new Error("expected new");
  const id = r.item.id;
  store.transition({ id, from: "received", to: "classified" });
  store.transition({ id, from: "classified", to: "proposal_posting" });
  store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: "p1" } });
  store.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "U1" } });
  return id;
}

describe("states for recovery (plan sections 3, 4, 9)", () => {
  it("allows exactly the new recovery edges", () => {
    // one more create attempt after clean reconciliation
    expect(canTransition("issue_creating", "approved")).toBe(true);
    // limits and unreadable state park an item
    for (const s of ["received", "classified", "proposal_posting", "approved"] as const) expect(canTransition(s, "needs_human"), s).toBe(true);
  });

  it("needs_human has no exits yet: the operator command adds them with its own authorisation", () => {
    for (const to of ["issue_created", "approved", "ignored", "issue_creating", "replied"] as const) expect(canTransition("needs_human", to), to).toBe(false);
  });

  it("still refuses the shortcuts", () => {
    expect(canTransition("proposed", "issue_creating")).toBe(false);
    expect(canTransition("needs_human", "issue_creating")).toBe(false); // a create always passes through approved
    expect(canTransition("needs_human", "replied")).toBe(false);
    expect(canTransition("issue_created", "approved")).toBe(false); // after a created issue nothing calls create again
    expect(canTransition("replied", "needs_human")).toBe(false);
    expect(canTransition("failed", "approved")).toBe(false);
  });
});

describe("recovery columns", () => {
  it("start at zero or null", () => {
    const store = openStore(tempDbPath());
    const item = store.getItem(approvedItem(store))!;
    expect(item).toMatchObject({ create_attempts: 0, reconcile_clean: 0, last_reconcile_at: null, creator_login: null, first_create_at: null });
  });

  it("can be written by a transition", () => {
    const store = openStore(tempDbPath());
    const id = approvedItem(store);
    store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: 5, creator_login: "bot", create_attempts: 1 } });
    expect(store.getItem(id)).toMatchObject({ state: "issue_creating", creator_login: "bot", create_attempts: 1 });
  });
});

describe("update (a guarded in-place write)", () => {
  it("writes the patch while the item is in the expected state, and never changes the state", () => {
    const store = openStore(tempDbPath());
    const id = approvedItem(store);
    expect(store.update({ id, state: "approved", patch: { attempts: 2, last_error: "x", next_attempt_at: 99 } })).toBe(true);
    expect(store.getItem(id)).toMatchObject({ state: "approved", attempts: 2, last_error: "x", next_attempt_at: 99 });
  });

  it("returns false and writes nothing when the item has moved on", () => {
    const store = openStore(tempDbPath());
    const id = approvedItem(store);
    expect(store.update({ id, state: "proposed", patch: { attempts: 9 } })).toBe(false);
    expect(store.getItem(id)?.attempts).toBe(0);
  });

  it("writes null to clear a column", () => {
    const store = openStore(tempDbPath());
    const id = approvedItem(store);
    store.update({ id, state: "approved", patch: { next_attempt_at: 5 } });
    store.update({ id, state: "approved", patch: { next_attempt_at: null } });
    expect(store.getItem(id)?.next_attempt_at).toBeNull();
  });
});

describe("opening a database created before the recovery columns existed", () => {
  it("adds the missing columns and keeps the data", () => {
    const path = tempDbPath();
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE events (event_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, type TEXT NOT NULL, received_at INTEGER NOT NULL);
      CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, message_ts TEXT NOT NULL, thread_ts TEXT, author TEXT NOT NULL, text TEXT NOT NULL,
        state TEXT NOT NULL, triage_json TEXT, project TEXT, kind TEXT, issue_title TEXT, issue_body TEXT, proposal_ts TEXT, approved_by TEXT, creating_started_at INTEGER,
        issue_number INTEGER, issue_url TEXT, reply_ts TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, next_attempt_at INTEGER, lease_until INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (channel_id, message_ts));
      INSERT INTO items (channel_id, message_ts, author, text, state, created_at, updated_at) VALUES ('C0000001A', '1.1', 'U1', 'kept', 'received', 1, 1);`);
    old.close();
    const store = openStore(path);
    expect(store.getItem(1)).toMatchObject({ text: "kept", create_attempts: 0, reconcile_clean: 0, creator_login: null, first_create_at: null });
    expect(store.update({ id: 1, state: "received", patch: { creator_login: "bot", first_create_at: 5 } })).toBe(true);
    openStore(path).close(); // opening twice is harmless
  });
});
