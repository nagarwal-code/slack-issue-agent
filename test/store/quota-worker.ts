// Runs inside a worker thread: its own SQLite connection, racing the other workers for the same user's quota.
import { parentPort, workerData } from "node:worker_threads";
import { openStore } from "../../src/store/store.js";

const { path, ids, user, max, at, windowMs } = workerData as { path: string; ids: number[]; user: string; max: number; at: number; windowMs: number };
const store = openStore(path);
const won: number[] = [];
for (const id of ids) {
  const r = store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: at, first_create_at: at }, quota: { user, max, since: at - windowMs } });
  if (r === "applied") won.push(id);
}
parentPort!.postMessage(won);
