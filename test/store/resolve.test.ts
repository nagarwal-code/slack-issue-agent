import { describe, expect, it } from "vitest";
import { openStore, type Store } from "../../src/store/store.js";
import { msg, tempDbPath } from "./helpers.js";

function parked(store: Store, extra: Record<string, unknown> = {}) {
  const r = store.ingest(msg());
  if (r.kind !== "new") throw new Error("expected new");
  const id = r.item.id;
  store.transition({ id, from: "received", to: "classified", patch: { project: "web", kind: "bug" } });
  store.transition({ id, from: "classified", to: "proposal_posting" });
  store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: "p" } });
  store.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "U1", target_repo: "o/r" } });
  store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: 1, creator_login: "bot", create_attempts: 1 } });
  store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: "reconcile_incomplete", ...extra } });
  return id;
}
const who = { actor: "nimisha", reason: "checked the repo by hand" };

describe("resolve: the only way out of needs_human (plan section 4)", () => {
  it("transition refuses to leave needs_human, so no ordinary code path can resume a parked item", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    expect(() => store.transition({ id, from: "needs_human", to: "approved" })).toThrow(/needs_human/);
    expect(store.getItem(id)?.state).toBe("needs_human");
  });

  it("adopt: records the issue, moves to issue_created, and writes one audit row", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    expect(store.resolve({ id, action: "adopt", issueNumber: 12, issueUrl: "https://github.com/o/r/issues/12", ...who })).toEqual({ ok: true });
    expect(store.getItem(id)).toMatchObject({ state: "issue_created", issue_number: 12, issue_url: "https://github.com/o/r/issues/12" });
    expect(store.audit(id)).toMatchObject([{ actor: "nimisha", action: "adopt", reason: "checked the repo by hand", from_state: "needs_human", to_state: "issue_created" }]);
  });

  it("confirm_absent: back to approved with the operator as approver, once per item", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    expect(store.resolve({ id, action: "confirm_absent", ...who })).toEqual({ ok: true });
    expect(store.getItem(id)).toMatchObject({ state: "approved", approved_by: "operator:nimisha", reconcile_clean: 0, last_reconcile_at: null });
    // it parks again later: a second confirm-absent is refused
    store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: 2, create_attempts: 2 } });
    store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: "no_issue_after_retry" } });
    expect(store.resolve({ id, action: "confirm_absent", ...who })).toEqual({ ok: false, reason: "confirm_absent_already_used" });
    expect(store.getItem(id)?.state).toBe("needs_human");
  });

  it("confirm_absent restarts the failure accounting and the 24h clock, so the item is not parked again at once", () => {
    let t = 1_000;
    const store = openStore(tempDbPath(), { now: () => t });
    const id = parked(store, { attempts: 4, outages: 7, next_attempt_at: 5 });
    t = 5 * 24 * 3_600_000;
    store.resolve({ id, action: "confirm_absent", ...who });
    expect(store.getItem(id)).toMatchObject({ attempts: 0, outages: 0, next_attempt_at: null, created_at: t });
  });

  it("confirm_absent is refused when an issue number is stored", () => {
    const store = openStore(tempDbPath());
    const id = parked(store, { issue_number: 5, issue_url: "https://github.com/o/r/issues/5" });
    expect(store.resolve({ id, action: "confirm_absent", ...who })).toEqual({ ok: false, reason: "issue_number_stored" });
    expect(store.getItem(id)?.state).toBe("needs_human");
  });

  it("confirm_absent is refused for an item no approver ever approved, and when a duplicate is known to exist", () => {
    const store = openStore(tempDbPath());
    const r = store.ingest(msg({ messageTs: "1700000000.000900" }));
    if (r.kind !== "new") throw new Error("expected new");
    store.transition({ id: r.item.id, from: "received", to: "needs_human", patch: { last_error: "stored_triage_invalid" } });
    expect(store.resolve({ id: r.item.id, action: "confirm_absent", ...who })).toEqual({ ok: false, reason: "never_approved" });

    const other = openStore(tempDbPath());
    const dup = parked(other, { last_error: "duplicate_marker" });
    expect(other.resolve({ id: dup, action: "confirm_absent", ...who })).toEqual({ ok: false, reason: "duplicate_exists" });
    expect(other.resolve({ id: dup, action: "drop", ...who })).toEqual({ ok: true });
  });

  it("adopt restarts the failure accounting, so the reply retries start at the short backoff", () => {
    const store = openStore(tempDbPath());
    const id = parked(store, { attempts: 5, outages: 3, next_attempt_at: 99, last_error: "retry_limit" });
    store.resolve({ id, action: "adopt", issueNumber: 3, issueUrl: "https://github.com/o/r/issues/3", ...who });
    expect(store.getItem(id)).toMatchObject({ attempts: 0, outages: 0, next_attempt_at: null, last_error: null });
  });

  it("drop: moves to ignored", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    expect(store.resolve({ id, action: "drop", ...who })).toEqual({ ok: true });
    expect(store.getItem(id)?.state).toBe("ignored");
  });

  it.each([
    ["an item that is not parked", (s: Store) => { const r = s.ingest(msg()); return r.kind === "new" ? r.item.id : 0; }, "not_needs_human"],
    ["a missing item", () => 9999, "not_found"],
  ])("refuses %s, and writes no audit row", (_n, make, reason) => {
    const store = openStore(tempDbPath());
    const id = make(store);
    expect(store.resolve({ id, action: "drop", ...who })).toEqual({ ok: false, reason });
    expect(store.audit(id)).toHaveLength(0);
  });

  it.each([
    ["no actor", { actor: "", reason: "x" }],
    ["no reason", { actor: "me", reason: "  " }],
  ])("refuses %s", (_n, w) => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    expect(store.resolve({ id, action: "drop", ...w })).toEqual({ ok: false, reason: "actor_and_reason_required" });
    expect(store.getItem(id)?.state).toBe("needs_human");
  });

  it("adopt needs a positive whole issue number", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    for (const n of [0, -1, 1.5, NaN]) expect(store.resolve({ id, action: "adopt", issueNumber: n, issueUrl: "https://github.com/o/r/issues/1", ...who })).toEqual({ ok: false, reason: "bad_issue_number" });
  });

  it("two operators resolving at once: one wins, one audit row", () => {
    const path = tempDbPath();
    const a = openStore(path);
    const b = openStore(path);
    const id = parked(a);
    const r = [a.resolve({ id, action: "drop", ...who }), b.resolve({ id, action: "confirm_absent", ...who })];
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(a.audit(id)).toHaveLength(1);
  });
});
