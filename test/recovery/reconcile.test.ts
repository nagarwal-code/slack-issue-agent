import { describe, expect, it } from "vitest";
import { reconcileItem } from "../../src/recovery/reconcile.js";
import { fileIssue, replyIssue } from "../../src/slack/handlers.js";
import { fakeGitHub } from "../slack/fakes.js";
import { approved, MIN, world } from "./helpers.js";

const url = (n: number) => `https://github.com/saksham-ancilar/shopsy-web/issues/${n}`;
const hit = (n: number) => ({ complete: true as const, matches: [{ number: n, url: url(n) }] });
const none = { complete: true as const, matches: [] };

// Files once with an ambiguous outcome, leaving the item in issue_creating.
async function ambiguous(github = fakeGitHub({ kind: "ambiguous" })) {
  const w = world({ github });
  const a = await approved(w);
  await fileIssue(w.deps, a.id);
  expect(w.store.getItem(a.id)?.state).toBe("issue_creating");
  expect(github.calls).toHaveLength(1);
  return { w, ...a, github };
}

describe("reconcileItem (plan section 4)", () => {
  it("does nothing before the settle delay, and never lists", async () => {
    const { w, id, github } = await ambiguous();
    w.clock.t += 1 * MIN;
    expect(await reconcileItem(w.deps, id)).toBe("wait");
    expect(github.finds).toHaveLength(0);
    expect(github.calls).toHaveLength(1);
  });

  it("exactly one marker match: adopts it, replies, and never creates again", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push(hit(41));
    w.clock.t += 3 * MIN;
    expect(await reconcileItem(w.deps, id)).toBe("adopted");
    expect(w.store.getItem(id)).toMatchObject({ state: "replied", issue_number: 41, issue_url: url(41) });
    expect(w.slack.posts.at(-1)!.text).toContain(url(41));
    expect(github.calls).toHaveLength(1);
  });

  it("lists with the login stored before the create, and since = when the create started", async () => {
    const { w, id, github } = await ambiguous();
    const started = w.store.getItem(id)!.creating_started_at!;
    github.listings.push(hit(1));
    w.clock.t += 3 * MIN;
    await reconcileItem(w.deps, id);
    expect(github.finds[0]).toMatchObject({ owner: "saksham-ancilar", repo: "shopsy-web", creator: "bot-login", since: new Date(started).toISOString() });
  });

  it("more than one match: needs_human (a duplicate exists), no create", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push({ complete: true, matches: [{ number: 1, url: url(1) }, { number: 2, url: url(2) }] });
    w.clock.t += 3 * MIN;
    expect(await reconcileItem(w.deps, id)).toBe("needs_human");
    expect(w.store.getItem(id)).toMatchObject({ state: "needs_human", last_error: "duplicate_marker", issue_number: null });
    expect(github.calls).toHaveLength(1);
  });

  it.each([
    ["a truncated listing", { complete: false as const, error: "truncated" as const }],
    ["a listing error", { complete: false as const, error: "request_failed" as const }],
    ["a thrown error", new Error("boom")],
  ])("%s: needs_human, and never read as 'no match'", async (_n, listing) => {
    const { w, id, github } = await ambiguous();
    github.listings.push(listing);
    w.clock.t += 3 * MIN;
    expect(await reconcileItem(w.deps, id)).toBe("needs_human");
    expect(w.store.getItem(id)?.state).toBe("needs_human");
    expect(github.calls).toHaveLength(1);
  });

  it("one clean pass is not enough: it waits, then a second clean pass spaced later allows one more create", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push(none);
    w.clock.t += 3 * MIN;
    expect(await reconcileItem(w.deps, id)).toBe("wait");
    expect(w.store.getItem(id)).toMatchObject({ state: "issue_creating", reconcile_clean: 1 });
    expect(github.calls).toHaveLength(1);

    w.clock.t += 1 * MIN; // too soon for the second pass
    expect(await reconcileItem(w.deps, id)).toBe("wait");
    expect(github.finds).toHaveLength(1);

    w.clock.t += 2 * MIN;
    github.listings[0] = none;
    expect(await reconcileItem(w.deps, id)).toBe("retry");
    expect(github.calls).toHaveLength(2); // exactly one more create, as a new attempt
    expect(w.store.getItem(id)?.create_attempts).toBe(2);
  });

  it("after the retry, the listing still starts at the FIRST attempt, so a late first issue is not missed", async () => {
    const { w, id, github } = await ambiguous();
    const first = w.store.getItem(id)!.creating_started_at!;
    github.listings.push(none);
    for (let i = 0; i < 2; i++) { w.clock.t += 3 * MIN; await reconcileItem(w.deps, id); }
    expect(github.calls).toHaveLength(2);
    expect(w.store.getItem(id)!.creating_started_at).toBeGreaterThan(first);
    w.clock.t += 3 * MIN;
    await reconcileItem(w.deps, id);
    expect(github.finds.at(-1)!.since).toBe(new Date(first).toISOString());
  });

  it("two reconcilers that both saw the same clean state cause ONE retry, never a third create", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push(none);
    w.clock.t += 3 * MIN;
    await reconcileItem(w.deps, id); // first clean pass
    w.clock.t += 3 * MIN;
    github.findDelays.push(0, 40); // the second reconciler's listing is slow, so it decides on a stale read
    const r = await Promise.all([reconcileItem(w.deps, id), reconcileItem(w.deps, id)]);
    expect(r.filter((x) => x === "retry")).toHaveLength(1);
    expect(github.calls).toHaveLength(2);
    expect(w.store.getItem(id)?.create_attempts).toBe(2);
  });

  it("the retry keeps the FIRST attempt's creator, repo and listing start", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push(none);
    for (let i = 0; i < 2; i++) { w.clock.t += 3 * MIN; await reconcileItem(w.deps, id); }
    expect(github.calls).toHaveLength(2);
    github.loginName = "someone-else"; // token rotated between attempts
    w.clock.t += 3 * MIN;
    await reconcileItem(w.deps, id);
    expect(github.finds.at(-1)!.creator).toBe("bot-login");
  });

  it("lists and creates in the repo recorded at the first attempt, even if the registry changes", async () => {
    const { w, id, github } = await ambiguous();
    expect(w.store.getItem(id)?.target_repo).toBe("saksham-ancilar/shopsy-web");
    w.store.update({ id, state: "issue_creating", patch: { target_repo: "old-owner/old-repo" } }); // as if the registry had pointed elsewhere
    github.listings.push(none);
    for (let i = 0; i < 2; i++) { w.clock.t += 3 * MIN; await reconcileItem(w.deps, id); }
    expect(github.finds[0]).toMatchObject({ owner: "old-owner", repo: "old-repo" });
    expect(github.calls[1]).toMatchObject({ owner: "old-owner", repo: "old-repo" });
  });

  it("an issue_creating item with no stored creator is parked, never listed with a guessed login", async () => {
    const { w, id, github } = await ambiguous();
    w.store.update({ id, state: "issue_creating", patch: { creator_login: null } });
    w.clock.t += 3 * MIN;
    expect(await reconcileItem(w.deps, id)).toBe("needs_human");
    expect(github.finds).toHaveLength(0);
    expect(github.calls).toHaveLength(1);
  });

  it("proceeds at exactly the settle delay, and not a millisecond before", async () => {
    const { w, id, github } = await ambiguous();
    const started = w.store.getItem(id)!.creating_started_at!;
    github.listings.push(none);
    w.clock.t = started + 2 * MIN - 1;
    expect(await reconcileItem(w.deps, id)).toBe("wait");
    expect(github.finds).toHaveLength(0);
    w.clock.t = started + 2 * MIN;
    await reconcileItem(w.deps, id);
    expect(github.finds).toHaveLength(1);
  });

  it("a match that appears on the second pass is adopted, not duplicated", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push(none);
    w.clock.t += 3 * MIN;
    await reconcileItem(w.deps, id);
    w.clock.t += 3 * MIN;
    github.listings[0] = hit(9);
    expect(await reconcileItem(w.deps, id)).toBe("adopted");
    expect(github.calls).toHaveLength(1);
  });

  it("a second ambiguous attempt that also lists clean twice goes to needs_human, never a third create", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push(none);
    for (let i = 0; i < 2; i++) { w.clock.t += 3 * MIN; await reconcileItem(w.deps, id); }
    expect(github.calls).toHaveLength(2);
    expect(w.store.getItem(id)?.state).toBe("issue_creating");
    for (let i = 0; i < 2; i++) { w.clock.t += 3 * MIN; await reconcileItem(w.deps, id); }
    expect(w.store.getItem(id)).toMatchObject({ state: "needs_human", last_error: "no_issue_after_retry" });
    expect(github.calls).toHaveLength(2);
  });

  it("two reconcilers on one item adopt once and reply once", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push(hit(5));
    w.clock.t += 3 * MIN;
    const r = await Promise.all([reconcileItem(w.deps, id), reconcileItem(w.deps, id)]);
    expect(r.filter((x) => x === "adopted")).toHaveLength(1);
    expect(w.slack.posts.filter((p) => p.text.includes(url(5)))).toHaveLength(1);
    expect(github.calls).toHaveLength(1);
  });

  it("ignores an item that is not in issue_creating", async () => {
    const w = world();
    const a = await approved(w);
    expect(await reconcileItem(w.deps, a.id)).toBe("skip");
    expect(w.github.finds).toHaveLength(0);
  });
});

describe("replyIssue (reply-only recovery, plan section 4)", () => {
  async function createdButUnreplied() {
    const github = fakeGitHub();
    const w = world({ github });
    const a = await approved(w);
    const realPost = w.slack.postMessage;
    w.slack.postMessage = async () => { throw new Error("slack down"); }; // the reply fails
    await fileIssue(w.deps, a.id);
    w.slack.postMessage = realPost;
    expect(w.store.getItem(a.id)?.state).toBe("issue_created");
    return { w, ...a, github };
  }

  it("posts the reply and finishes, with no further create", async () => {
    const { w, id, github } = await createdButUnreplied();
    await replyIssue(w.deps, id);
    expect(w.store.getItem(id)?.state).toBe("replied");
    expect(github.calls).toHaveLength(1);
    expect(github.finds).toHaveLength(0);
  });

  it("a reply for issue #1 is not mistaken for an existing reply for issue #12", async () => {
    const { w, id, ts } = await createdButUnreplied();
    w.store.update({ id, state: "issue_created", patch: { issue_url: "https://github.com/o/r/issues/1" } });
    await w.slack.postMessage({ channel: "C0000001A", thread_ts: ts, text: "Filed: https://github.com/o/r/issues/12" });
    await replyIssue(w.deps, id);
    expect(w.slack.posts.at(-1)).toMatchObject({ text: "Issue created: https://github.com/o/r/issues/1", ref: `reply-ref:C0000001A:${ts}` });
    expect(w.store.getItem(id)?.state).toBe("replied");
  });

  it("recognises our reply when Slack returns the URL wrapped in angle brackets", async () => {
    const { w, id, ts } = await createdButUnreplied();
    const landed = await w.slack.postMessage({ channel: "C0000001A", thread_ts: ts, text: "Filed: <https://github.com/o/r/issues/7>" });
    const before = w.slack.posts.length;
    await replyIssue(w.deps, id);
    expect(w.slack.posts).toHaveLength(before);
    expect(w.store.getItem(id)?.reply_ts).toBe(landed.ts);
  });

  it("does not post twice if our reply already landed before a crash (found by its hidden ref)", async () => {
    const { w, id, ts } = await createdButUnreplied();
    const landed = await w.slack.postMessage({ channel: "C0000001A", thread_ts: ts, ref: `reply-ref:C0000001A:${ts}`, text: "Issue created: https://github.com/o/r/issues/7" });
    const before = w.slack.posts.length;
    await replyIssue(w.deps, id);
    expect(w.slack.posts).toHaveLength(before);
    expect(w.store.getItem(id)).toMatchObject({ state: "replied", reply_ts: landed.ts });
  });

  it("does not post twice if a pre-upgrade reply (visible text, no ref) already landed", async () => {
    const { w, id, ts } = await createdButUnreplied();
    const landed = await w.slack.postMessage({ channel: "C0000001A", thread_ts: ts, text: "Filed: https://github.com/o/r/issues/7" });
    const before = w.slack.posts.length;
    await replyIssue(w.deps, id);
    expect(w.slack.posts).toHaveLength(before);
    expect(w.store.getItem(id)).toMatchObject({ state: "replied", reply_ts: landed.ts });
  });

  it("is a no-op for any state but issue_created", async () => {
    const w = world();
    const a = await approved(w);
    const before = w.slack.posts.length;
    await replyIssue(w.deps, a.id);
    expect(w.slack.posts).toHaveLength(before);
  });
});

describe("operator confirm-absent through to the next create", () => {
  it("allows exactly one more createIssue, and a further ambiguous outcome is not retried again", async () => {
    const { w, id, github } = await ambiguous();
    github.listings.push(none);
    w.store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: "reconcile_incomplete" } });
    expect(w.store.resolve({ id, action: "confirm_absent", actor: "op", reason: "checked by hand" })).toEqual({ ok: true });
    expect(github.calls).toHaveLength(1);
    await fileIssue(w.deps, id); // the sweeper's path for an approved item
    expect(github.calls).toHaveLength(2);
    expect(w.store.getItem(id)?.state).toBe("issue_creating");
    expect(w.store.resolve({ id, action: "confirm_absent", actor: "op", reason: "again" })).toMatchObject({ ok: false });
    expect(github.calls).toHaveLength(2);
  });
});

