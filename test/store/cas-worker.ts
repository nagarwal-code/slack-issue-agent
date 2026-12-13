// Runs inside a worker thread: a separate SQLite connection, racing the other workers for the same rows.
import { parentPort, workerData } from "node:worker_threads";
import { openStore } from "../../src/store/store.js";

const { path, ids } = workerData as { path: string; ids: number[] };
const store = openStore(path);
const won: number[] = [];
for (const id of ids) if (store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: 1 } }) === "applied") won.push(id);
parentPort!.postMessage(won);
