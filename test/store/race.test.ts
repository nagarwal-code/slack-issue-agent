import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { openStore } from "../../src/store/store.js";
import { msg, tempDbPath } from "./helpers.js";

// DatabaseSync is synchronous, so two calls on one thread can never overlap. Real contention needs separate
// connections running at the same time: here, worker threads (a stand-in for two processes) racing for the same rows.
const race = (path: string, ids: number[]) =>
  new Promise<number[]>((resolve, reject) => {
    const w = new Worker(new URL("./cas-worker.ts", import.meta.url), { workerData: { path, ids }, execArgv: ["--import", "tsx"] });
    w.once("message", resolve);
    w.once("error", reject);
  });

it("approved -> issue_creating: across 4 concurrent connections every item has exactly one winner", async () => {
  const path = tempDbPath();
  const store = openStore(path);
  const ids: number[] = [];
  for (let i = 0; i < 200; i++) {
    const r = store.ingest(msg({ eventId: `Ev${i}`, messageTs: `1700000000.${String(i).padStart(6, "0")}` }));
    if (r.kind !== "new") throw new Error("expected new");
    const id = r.item.id;
    store.transition({ id, from: "received", to: "classified" });
    store.transition({ id, from: "classified", to: "proposal_posting" });
    store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: `p${i}` } });
    store.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "U1" } });
    ids.push(id);
  }
  const wins = (await Promise.all([race(path, ids), race(path, ids), race(path, ids), race(path, ids)])).flat();
  expect(wins).toHaveLength(ids.length); // never more than one winner per item (that would be a double createIssue)
  expect(new Set(wins).size).toBe(ids.length); // and never zero
  expect(ids.every((id) => store.getItem(id)?.state === "issue_creating")).toBe(true);
}, 30_000);
