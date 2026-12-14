// States and allowed transitions from docs/plan.md section 3. Every state change goes through
// store.transition (a compare-and-swap), which refuses any pair that is not listed here.
export const states = [
  "received", "classified", "proposal_posting", "proposed", "approved", "issue_creating", "issue_created", "replied",
  "triage_failed", "expired", "ignored", "needs_info", "needs_human", "failed",
] as const;
export type State = (typeof states)[number];

const next: Record<State, readonly State[]> = {
  received: ["classified", "triage_failed", "ignored", "needs_human"], // ignored: the source message was deleted
  classified: ["proposal_posting", "ignored", "needs_info", "needs_human"],
  proposal_posting: ["proposed", "ignored", "needs_human"],
  proposed: ["approved", "ignored", "expired"], // ignored: the source message was deleted
  approved: ["issue_creating", "ignored", "needs_human"],
  issue_creating: ["issue_created", "failed", "needs_human", "approved"], // approved: the one more attempt after clean reconciliation
  issue_created: ["replied"],
  needs_info: ["classified", "received", "ignored"], // received: the author's one follow-up reply (store.ingest does that write itself); ignored: the source message was deleted
  // needs_human exits only through store.resolve (the operator command). store.transition refuses to leave it.
  needs_human: ["issue_created", "approved", "ignored"],
  replied: [], triage_failed: [], expired: [], ignored: [], failed: [],
};

export const canTransition = (from: State, to: State): boolean => next[from].includes(to);
