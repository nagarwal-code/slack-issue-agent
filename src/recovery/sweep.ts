import type { Item } from "../store/store.js";
import { applyExistingApproval, clarifyItem, fileIssue, note, postProposal, proposeItem, processItem, replyIssue, type Deps } from "../slack/handlers.js";
import { BACKOFF_BASE_MS, BACKOFF_CAP_MS, EXPIRY_MS, GIVE_UP_MS, LEASE_MS, MAX_COUNTED_FAILURES, STALE_MS } from "./config.js";
import { reconcileItem } from "./reconcile.js";

// startupBefore: at startup, items last touched before this moment predate the process, so no live handler holds them.
// stopped: checked between items, so shutdown waits for at most the item in flight.
type Opts = { startupBefore?: number; random?: () => number; stopped?: () => boolean };
type Accounted = "received" | "classified" | "proposal_posting" | "approved" | "issue_created" | "needs_info";
const ACCOUNTED: readonly string[] = ["received", "classified", "proposal_posting", "approved", "issue_created"];

/**
 * One sweeper pass (plan section 3). It only resumes work through the paths that already hold the safeguards:
 * `fileIssue` (the approved -> issue_creating CAS), `reconcileItem` and `replyIssue`. It never calls createIssue itself.
 * Each item is leased first, so the sweeper never works on an item a live worker holds.
 */
export async function sweepOnce(d: Deps, { startupBefore, random = Math.random, stopped = () => false }: Opts = {}): Promise<void> {
  // Approvals whose human check failed transiently (see persistChecked). applyExistingApproval queues the item again if Slack is
  // still down, and returns at once for an item that is no longer `proposed`, so the queue empties by itself.
  for (const id of [...(d.recheck ?? [])]) {
    if (stopped()) return;
    d.recheck!.delete(id);
    await applyExistingApproval(d, id);
  }
  const clock = () => (d.now ?? Date.now)();
  for (const item of d.store.listSweepable(clock())) {
    if (stopped()) return;
    // A pass can take minutes in an outage: every timestamp is read when it is used, never carried over from the pass start.
    const now = clock();
    // A question that kept failing for a permanent reason is not retried for ever (a missing question is not worth an operator).
    if (item.state === "needs_info" && item.attempts >= MAX_COUNTED_FAILURES) continue;
    if (!d.store.claim({ id: item.id, state: item.state, now, until: now + LEASE_MS })) continue;
    try {
      await recover(d, item, now, startupBefore, random);
    } catch (e) {
      d.log.error({ reason: "sweep_item_failed", itemId: item.id, err: String(e) });
      if (ACCOUNTED.includes(item.state)) account(d, item.id, item.state as Accounted, clock(), random, "outage");
    } finally {
      d.store.release(item.id);
    }
  }
}

async function recover(d: Deps, item: Item, now: number, startupBefore: number | undefined, random: () => number): Promise<void> {
  // Idle: no live handler is still working on it (stale), or a backoff we scheduled has come due.
  const idle = (startupBefore !== undefined && item.updated_at < startupBefore) || item.next_attempt_at !== null || now - item.updated_at >= STALE_MS;
  // Forget the last failure before trying again: whatever is recorded afterwards is this attempt's.
  if (idle && ACCOUNTED.includes(item.state)) d.store.update({ id: item.id, state: item.state, patch: { last_error: null } });
  switch (item.state) {
    case "proposed":
      if (now - item.updated_at >= EXPIRY_MS) d.store.transition({ id: item.id, from: "proposed", to: "expired" });
      // Predates this process: an approval may have been lost between storing the proposal and reading its reactions.
      else if (startupBefore !== undefined && item.updated_at < startupBefore) await applyExistingApproval(d, item.id);
      return;
    case "issue_creating":
      await reconcileItem(d, item.id); // its own schedule (settle and spacing), not the backoff
      return;
    case "needs_info": {
      // Not through settle: a posted question leaves the state as it was, so progress is the question being stored.
      const failed = idle ? await clarifyItem(d, item.id, true) : undefined;
      if (failed) account(d, item.id, "needs_info", now, random, failed);
      return;
    }
    case "received":
      if (idle) await processItem(d, item.id);
      break;
    case "classified":
      if (idle) await proposeItem(d, item.id);
      break;
    case "proposal_posting":
      if (idle) await postProposal(d, item.id);
      break;
    case "approved":
      if (idle) await fileIssue(d, item.id);
      break;
    case "issue_created":
      if (idle) await replyIssue(d, item.id);
      break;
    default:
      return;
  }
  if (idle) await settle(d, item, random);
}

// After a resumed step: if the item has not moved, the step failed. Count it by kind, back off, and give up when due.
async function settle(d: Deps, before: Item, random: () => number): Promise<void> {
  const after = d.store.getItem(before.id);
  if (!after || after.state !== before.state) return; // progress
  const kind = after.last_error?.startsWith("error:") ? "error" : "outage";
  account(d, after.id, after.state as Accounted, (d.now ?? Date.now)(), random, kind);
}

function account(d: Deps, id: number, state: Accounted, now: number, random: () => number, kind: "outage" | "error"): void {
  const item = d.store.getItem(id);
  if (!item || item.state !== state) return;
  const attempts = item.attempts + (kind === "error" ? 1 : 0);
  const outages = item.outages + (kind === "outage" ? 1 : 0);

  // issue_created keeps retrying its reply forever: the issue exists, only the thank-you is missing. needs_info never goes to a human.
  if (state !== "issue_created" && state !== "needs_info") {
    const reason = attempts >= MAX_COUNTED_FAILURES ? "retry_limit" : now - item.created_at >= GIVE_UP_MS ? "timeout_24h" : undefined;
    if (reason) {
      if (d.store.transition({ id, from: state, to: "needs_human", patch: { attempts, outages, last_error: reason } }) === "applied") {
        d.log.error({ reason: "needs_human", itemId: id, why: reason });
        void note(d, item, "I wasn't able to process this message after several attempts, so I've flagged it for a teammate to review.");
      }
      return;
    }
  }
  const step = attempts + outages - 1;
  const delay = Math.min(BACKOFF_BASE_MS * 2 ** step, BACKOFF_CAP_MS) * (0.8 + 0.4 * random());
  d.store.update({ id, state, patch: { attempts, outages, next_attempt_at: now + delay } });
}
