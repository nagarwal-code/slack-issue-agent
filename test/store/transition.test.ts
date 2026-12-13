import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { canTransition, states } from "../../src/store/states.js";
import { openStore, type Store } from "../../src/store/store.js";
import { msg, tempDbPath } from "./helpers.js";

function newItem(store: Store) {
  const r = store.ingest(msg());
  if (r.kind !== "new") throw new Error("expected a new item");
  return r.item.id;
}
// Walks an item to `proposed` the legal way.
function toProposed(store: Store, id: number) {
  expect(store.transition({ id, from: "received", to: "classified", patch: { project: "web", kind: "bug" } })).toBe("applied");
  expect(store.transition({ id, from: "classified", to: "proposal_posting", patch: { issue_title: "t", issue_body: "b" } })).toBe("applied");
  expect(store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: "1700000009.000300" } })).toBe("applied");
}
const ev = (eventId: string) => ({ eventId, teamId: "T1", type: "reaction_added" });

describe("transition is a compare-and-swap (plan section 3)", () => {
  it("moves the state and writes the patch", () => {
    const store = openStore(tempDbPath());
    const id = newItem(store);
    toProposed(store, id);
    expect(store.getItem(id)).toMatchObject({ state: "proposed", project: "web", kind: "bug", issue_title: "t", issue_body: "b", proposal_ts: "1700000009.000300" });
    expect(store.getByProposal("C0000001A", "1700000009.000300")?.id).toBe(id);
    expect(store.getByProposal("C0000001A", "1700000099.000000")).toBeUndefined();
  });

  it("returns false and changes nothing when the item is not in the `from` state", () => {
    const store = openStore(tempDbPath());
    const id = newItem(store);
    toProposed(store, id);
    const before = store.getItem(id);
    expect(store.transition({ id, from: "classified", to: "ignored", patch: { last_error: "x" } })).toBe("cas_lost");
    expect(store.getItem(id)).toEqual(before);
  });

  it("throws on a transition the table does not allow, without touching the item", () => {
    const store = openStore(tempDbPath());
    const id = newItem(store);
    expect(() => store.transition({ id, from: "received", to: "issue_creating" })).toThrow(/illegal transition/);
    expect(() => store.transition({ id, from: "proposed", to: "issue_creating" })).toThrow(/illegal transition/);
    expect(store.getItem(id)?.state).toBe("received");
  });

  it("cannot create an issue without passing through approved, and terminal states have no exits", () => {
    expect(canTransition("proposed", "issue_creating")).toBe(false);
    expect(canTransition("approved", "issue_creating")).toBe(true);
    for (const s of ["replied", "triage_failed", "expired", "ignored", "failed", "needs_human"] as const) {
      for (const to of states) expect(canTransition(s, to), `${s} -> ${to}`).toBe(false);
    }
  });

  it("with an event, a reaction seen before changes nothing (a redelivered ✅)", () => {
    const store = openStore(tempDbPath());
    const id = newItem(store);
    toProposed(store, id);
    expect(store.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "U1" }, event: ev("EvR1") })).toBe("applied");
    // Same event again, even from a state that would otherwise match.
    expect(store.transition({ id, from: "approved", to: "issue_creating", event: ev("EvR1") })).toBe("event_seen");
    expect(store.getItem(id)?.state).toBe("approved");
  });

  it("a lost CAS records the event but leaves the item untouched", () => {
    const store = openStore(tempDbPath());
    const id = newItem(store);
    // Wrong `from` state: the event is recorded as seen, and the item and its approver are unchanged.
    expect(store.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "U1" }, event: ev("EvR2") })).toBe("cas_lost");
    expect(store.getItem(id)).toMatchObject({ state: "received", approved_by: null });
    expect(store.recordEvent(ev("EvR2"))).toBe(false); // recorded, so a redelivery is a duplicate
  });
});

describe("a second connection loses once the first has won (sequential; real contention is in race.test.ts)", () => {
  it("proposed -> approved: exactly one of two connections to the same file changes the row", () => {
    const path = tempDbPath();
    const a = openStore(path);
    const b = openStore(path);
    const id = newItem(a);
    toProposed(a, id);
    const results = [
      a.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "UA" }, event: ev("EvA") }),
      b.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "UB" }, event: ev("EvB") }),
    ];
    expect(results.filter((r) => r === "applied")).toHaveLength(1);
    expect(results.filter((r) => r === "cas_lost")).toHaveLength(1);
    const item = a.getItem(id)!;
    expect(item.state).toBe("approved");
    expect(item.approved_by).toBe(results[0] === "applied" ? "UA" : "UB");
  });

  it("approved -> issue_creating: exactly one winner, so exactly one caller may call GitHub", async () => {
    const path = tempDbPath();
    const stores = [openStore(path), openStore(path), openStore(path)];
    const id = newItem(stores[0]!);
    toProposed(stores[0]!, id);
    expect(stores[0]!.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "U1" } })).toBe("applied");
    const wins = await Promise.all(stores.map(async (s) => s.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: 1 } })));
    expect(wins.filter((r) => r === "applied")).toHaveLength(1);
  });

  it("two connections ingesting the same message give one item", () => {
    const path = tempDbPath();
    const [a, b] = [openStore(path), openStore(path)];
    const r = [a.ingest(msg({ eventId: "Ev1" })), b.ingest(msg({ eventId: "Ev2" }))];
    expect(r.filter((x) => x.kind === "new")).toHaveLength(1);
    expect(a.countItems()).toBe(1);
  });
});

describe("atomicity", () => {
  it("an error inside the transaction rolls back the event stored with it", () => {
    const store = openStore(tempDbPath());
    const a = newItem(store);
    const r = store.ingest(msg({ eventId: "Ev9", messageTs: "1700000009.000009" }));
    if (r.kind !== "new") throw new Error("expected new");
    for (const id of [a, r.item.id]) {
      store.transition({ id, from: "received", to: "classified" });
      store.transition({ id, from: "classified", to: "proposal_posting" });
    }
    store.transition({ id: a, from: "proposal_posting", to: "proposed", patch: { proposal_ts: "same.ts" } });
    // The second item reuses the first one's proposal_ts: the unique index throws, mid-transaction.
    expect(() => store.transition({ id: r.item.id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: "same.ts" }, event: ev("EvRollback") })).toThrow();
    expect(store.getItem(r.item.id)?.state).toBe("proposal_posting");
    expect(store.recordEvent(ev("EvRollback"))).toBe(true); // the event was rolled back with the failed update
  });
});

describe("persistence", () => {
  it("a transaction that never commits leaves nothing behind (a crash mid-write)", () => {
    const path = tempDbPath();
    const store = openStore(path);
    store.close();
    const raw = new DatabaseSync(path);
    raw.exec("BEGIN IMMEDIATE");
    raw.prepare("INSERT INTO events (event_id, team_id, type, received_at) VALUES ('EvLost', 'T1', 'message', 1)").run();
    raw.close(); // closing without COMMIT is what a killed process does
    const again = openStore(path);
    expect(again.recordEvent({ eventId: "EvLost", teamId: "T1", type: "message" })).toBe(true);
  });

  it("state survives reopening the file", () => {
    const path = tempDbPath();
    const first = openStore(path);
    const id = newItem(first);
    first.close();
    expect(openStore(path).getItem(id)?.state).toBe("received");
  });

  it("the schema refuses an unknown state even from a bug elsewhere", () => {
    const path = tempDbPath();
    const store = openStore(path);
    const id = newItem(store);
    store.close();
    const raw = new DatabaseSync(path);
    expect(() => raw.prepare("UPDATE items SET state = 'bogus' WHERE id = ?").run(id)).toThrow();
  });
});
