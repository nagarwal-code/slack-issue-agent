import type { Deps } from "../slack/handlers.js";
import { fileIssue, replyIssue } from "../slack/handlers.js";
import { MAX_CREATE_ATTEMPTS, SETTLE_MS, SPACING_MS } from "./config.js";

export type ReconcileResult = "skip" | "wait" | "adopted" | "retry" | "needs_human";

/**
 * Decides an `issue_creating` item whose create outcome was ambiguous (plan section 4). It never creates on a guess:
 * only an exactly-one marker match is adopted, and only two clean, spaced listings allow one more create, once.
 * An incomplete listing is never read as "absent".
 */
export async function reconcileItem(d: Deps, id: number): Promise<ReconcileResult> {
  const now = (d.now ?? Date.now)();
  const item = d.store.getItem(id);
  if (!item || item.state !== "issue_creating" || item.creating_started_at === null) return "skip";
  if (now < item.creating_started_at + SETTLE_MS) return "wait";
  if (item.last_reconcile_at !== null && now < item.last_reconcile_at + SPACING_MS) return "wait";

  // Both were recorded before the first create. Without them we cannot tell where to look or whose issue to look for.
  const [owner, repo] = item.target_repo?.split("/") ?? [];
  if (!owner || !repo || !item.creator_login) return park(d, id, "incomplete_item");

  let found;
  try {
    found = await d.github.findByMarker({
      owner, repo, since: new Date(item.first_create_at ?? item.creating_started_at).toISOString(),
      ref: { channel: item.channel_id, ts: item.message_ts }, creator: item.creator_login,
    });
  } catch (e) {
    d.log.error({ reason: "reconcile_threw", itemId: id, err: String(e) });
    return park(d, id, "reconcile_incomplete");
  }
  if (!found.complete) return park(d, id, "reconcile_incomplete");
  if (found.matches.length > 1) return park(d, id, "duplicate_marker");

  const [match] = found.matches;
  if (match) {
    const won = d.store.transition({ id, from: "issue_creating", to: "issue_created", patch: { issue_number: match.number, issue_url: match.url } });
    if (won !== "applied") return "skip"; // another reconciler adopted it first
    await replyIssue(d, id);
    return "adopted";
  }

  // A clean listing. One is not proof: GitHub may list late. Record it and ask again after the spacing.
  if (item.reconcile_clean === 0) {
    d.store.update({ id, state: "issue_creating", patch: { reconcile_clean: 1, last_reconcile_at: now } });
    return "wait";
  }
  if (item.create_attempts >= MAX_CREATE_ATTEMPTS) return park(d, id, "no_issue_after_retry");

  // Two clean passes: one more create, as a new attempt through the same approved -> issue_creating CAS.
  // `expect` makes the decision binding: a reconciler working from a stale read (another one already retried) loses.
  const back = d.store.transition({
    id, from: "issue_creating", to: "approved", patch: { reconcile_clean: 0, last_reconcile_at: null },
    expect: { create_attempts: item.create_attempts, reconcile_clean: 1 },
  });
  if (back !== "applied") return "skip";
  await fileIssue(d, id);
  return "retry";
}

async function park(d: Deps, id: number, reason: string): Promise<ReconcileResult> {
  if (d.store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: reason } }) !== "applied") return "skip";
  const item = d.store.getItem(id)!;
  d.log.error({ reason: "needs_human", itemId: id, why: reason, marker: `slack-ref:${item.channel_id}:${item.message_ts}`, repo: item.project });
  try {
    await d.slack.postMessage({
      channel: item.channel_id, thread_ts: item.thread_ts ?? item.message_ts,
      text: "I couldn't confirm whether GitHub created this issue, so a human needs to check the repo and resolve it. I won't retry on my own.",
    });
  } catch (e) {
    d.log.error({ reason: "slack_post_failed", itemId: id, err: String(e) });
  }
  return "needs_human";
}
