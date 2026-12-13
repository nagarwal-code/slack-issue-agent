// States and allowed transitions from docs/plan.md section 3. Every state change goes through
// store.transition (a compare-and-swap), which refuses any pair that is not listed here.
export const states = [
  "received", "classified", "proposal_posting", "proposed", "approved", "issue_creating", "issue_created", "replied",
  "triage_failed", "expired", "ignored", "needs_info", "needs_human", "failed",
] as const;
export type State = (typeof states)[number];

const next: Record<State, readonly State[]> = {
  received: ["classified", "triage_failed", "ignored"], // ignored: the source message was deleted
  classified: ["proposal_posting", "ignored", "needs_info"],
  proposal_posting: ["proposed", "ignored"],
  proposed: ["approved", "ignored", "expired"], // ignored: the source message was deleted
  approved: ["issue_creating", "ignored"],
  issue_creating: ["issue_created", "failed", "needs_human"],
  issue_created: ["replied"],
  needs_info: ["classified"],
  // Terminal. needs_human exits only through the operator command (step 7), which extends this table.
  replied: [], triage_failed: [], expired: [], ignored: [], needs_human: [], failed: [],
};

export const canTransition = (from: State, to: State): boolean => next[from].includes(to);
