import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { openStore, type Store } from "../../src/store/store.js";
import { msg, tempDbPath } from "./helpers.js";

const HOUR = 3_600_000;
const MAX = 5;
let seq = 0;

function approvedItem(store: Store, user = "U1") {
  const n = ++seq;
  const r = store.ingest(msg({ eventId: `Ev${n}`, messageTs: `1700000000.${String(n).padStart(6, "0")}` }));
  if (r.kind !== "new") throw new Error("expected new");
  const id = r.item.id;
  store.transition({ id, from: "received", to: "classified" });
  store.transition({ id, from: "classified", to: "proposal_posting" });
  store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: `p${n}` } });
  store.transition({ id, from: "proposed", to: "approved", patch: { approved_by: user } });
  return id;
}
// The one call fileIssue makes: the licensed CAS, with the quota checked inside the same transaction.
const start = (store: Store, id: number, user: string, at: number) =>
  store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: at, first_create_at: at }, quota: { user, max: MAX, since: at - HOUR } });

describe("per-user issue quota, checked in the CAS transaction", () => {
  it("allows exactly 5 starts in an hour and refuses the 6th, leaving it approved and untouched", () => {
    const store = openStore(tempDbPath());
    const ids = Array.from({ length: 6 }, () => approvedItem(store));
    expect(ids.slice(0, 5).map((id) => start(store, id, "U1", 1_000_000 + id))).toEqual(Array(5).fill("applied"));
    expect(start(store, ids[5]!, "U1", 1_000_100)).toBe("rate_limited");
    expect(store.getItem(ids[5]!)).toMatchObject({ state: "approved", first_create_at: null, create_attempts: 0, creating_started_at: null });
  });

  it("is per approving user: another user's slots are separate, and the author is irrelevant", () => {
    const store = openStore(tempDbPath());
    const a = Array.from({ length: 5 }, () => approvedItem(store, "U1"));
    a.forEach((id) => start(store, id, "U1", 1_000_000));
    const other = approvedItem(store, "U2");
    expect(start(store, other, "U2", 1_000_000)).toBe("applied");
    expect(start(store, approvedItem(store, "U1"), "U1", 1_000_000)).toBe("rate_limited");
  });

  it("window boundary: a slot is held for 1 hour exactly, then freed", () => {
    const store = openStore(tempDbPath());
    const t = 5_000_000;
    const first = approvedItem(store);
    start(store, first, "U1", t);
    for (let i = 0; i < 4; i++) start(store, approvedItem(store), "U1", t + 10 * (i + 1));
    const next = approvedItem(store);
    expect(start(store, next, "U1", t + HOUR - 1)).toBe("rate_limited"); // 1 ms early: the first slot is still held
    expect(start(store, next, "U1", t + HOUR)).toBe("applied"); // exactly one hour after the first start: freed
    expect(start(store, approvedItem(store), "U1", t + HOUR + 5)).toBe("rate_limited"); // 5 held again (4 younger + the new one)
  });

  it("only real or possible creations hold a slot: a started, created, replied or parked-after-start item does; a refused one does not", () => {
    const store = openStore(tempDbPath());
    const t = 9_000_000;
    const ids = Array.from({ length: 5 }, () => approvedItem(store));
    ids.forEach((id) => start(store, id, "U1", t));
    const probe = () => start(store, approvedItem(store), "U1", t + 1);
    store.transition({ id: ids[0]!, from: "issue_creating", to: "issue_created", patch: { issue_number: 1, issue_url: "u" } });
    store.transition({ id: ids[0]!, from: "issue_created", to: "replied", patch: { reply_ts: "r" } });
    store.transition({ id: ids[1]!, from: "issue_creating", to: "needs_human", patch: { last_error: "retry_limit" } }); // may exist: still counts
    expect(probe()).toBe("rate_limited"); // 5 still held: replied, needs_human, and 3 in flight
    store.transition({ id: ids[2]!, from: "issue_creating", to: "failed", patch: { last_error: "github_422" } }); // GitHub definitely refused: frees its slot
    expect(probe()).toBe("applied");
  });

  it("a retry of the same item does not count against itself", () => {
    const store = openStore(tempDbPath());
    const t = 1_000_000;
    const ids = Array.from({ length: 5 }, () => approvedItem(store));
    ids.forEach((id) => start(store, id, "U1", t));
    store.transition({ id: ids[4]!, from: "issue_creating", to: "approved", patch: { last_error: "clean_reconcile" } }); // the one more attempt after clean reconciliation
    expect(start(store, ids[4]!, "U1", t + 1)).toBe("applied"); // its own earlier slot was released and is taken again, not double counted
  });

  it("a second caller for an item that just won gets cas_lost, not rate_limited (its own new slot is not counted against it)", () => {
    const store = openStore(tempDbPath());
    const t = 1_000_000;
    const others = Array.from({ length: 4 }, () => approvedItem(store));
    others.forEach((id) => start(store, id, "U1", t));
    const x = approvedItem(store);
    expect(start(store, x, "U1", t + 1)).toBe("applied"); // the fifth slot is x's own
    expect(start(store, x, "U1", t + 2)).toBe("cas_lost"); // a live job and a sweeper racing for x: the loser must not be told "limit reached"
  });

  it("without a quota the CAS behaves exactly as before", () => {
    const store = openStore(tempDbPath());
    const ids = Array.from({ length: 8 }, () => approvedItem(store));
    for (const id of ids) expect(store.transition({ id, from: "approved", to: "issue_creating", patch: { first_create_at: 1 } })).toBe("applied");
  });

  it("racing across 4 connections to one database, 12 approved items, one user: exactly 5 starts, never 6", async () => {
    const path = tempDbPath();
    const store = openStore(path);
    const ids = Array.from({ length: 12 }, () => approvedItem(store));
    const at = 2_000_000;
    const run = () =>
      new Promise<number[]>((resolve, reject) => {
        const w = new Worker(new URL("./quota-worker.ts", import.meta.url), { workerData: { path, ids, user: "U1", max: MAX, at, windowMs: HOUR }, execArgv: ["--import", "tsx"] });
        w.once("message", resolve);
        w.once("error", reject);
      });
    const wins = (await Promise.all([run(), run(), run(), run()])).flat();
    expect(wins).toHaveLength(MAX);
    expect(new Set(wins).size).toBe(MAX);
    expect(ids.filter((id) => store.getItem(id)!.state === "issue_creating")).toHaveLength(MAX);
    expect(ids.filter((id) => store.getItem(id)!.state === "approved")).toHaveLength(ids.length - MAX);
  }, 30_000);
});
