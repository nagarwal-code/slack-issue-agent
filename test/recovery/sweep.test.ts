import { describe, expect, it } from "vitest";
import { sweepOnce } from "../../src/recovery/sweep.js";
import { TriageFailed } from "../../src/triage/triage.js";
import { fileIssue, processItem } from "../../src/slack/handlers.js";
import { AUTHOR, APPROVER, BOT, CHANNEL, fakeGitHub, fakeSlack, msgBody, output } from "../slack/fakes.js";
import { persist } from "../../src/slack/handlers.js";
import { approved, MIN, world, type World } from "./helpers.js";

const HOUR = 60 * MIN;
const noJitter = { random: () => 0.5 }; // jitter factor 1.0
const TS = "1700000000.000100";

// Ingests a message and runs no job: the item sits in `received`, as after a crash right after the ack.
function received(w: World, ts = TS) {
  const r = persist(w.deps, msgBody({ ts }));
  expect(r).toBeTypeOf("function");
  return w.store.getByMessage(CHANNEL, ts)!.id;
}
const state = (w: World, id: number) => w.store.getItem(id)!.state;

describe("sweepOnce: received and classified", () => {
  it("re-triages a received item that went stale, and proposes it", async () => {
    const w = world();
    const id = received(w);
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("proposed");
    expect(w.slack.posts).toHaveLength(1);
  });

  it("leaves a fresh received item alone (a live handler may still be working on it)", async () => {
    let calls = 0;
    const w = world();
    w.deps.triage = async () => { calls++; return output(); };
    const id = received(w);
    w.clock.t += 10_000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("received");
    expect(calls).toBe(0);
  });

  it("at startup, items from before this process started are recovered at once", async () => {
    const w = world();
    const id = received(w);
    w.clock.t += 1000;
    await sweepOnce(w.deps, { ...noJitter, startupBefore: w.clock.t });
    expect(state(w, id)).toBe("proposed");
  });

  it("at startup, an item that arrived after this process started is left to its live handler", async () => {
    let calls = 0;
    const w = world();
    w.deps.triage = async () => { calls++; return output(); };
    const startedAt = w.clock.t;
    w.clock.t += 5000;
    const id = received(w); // a live message, its job already running elsewhere
    await sweepOnce(w.deps, { ...noJitter, startupBefore: startedAt });
    expect(state(w, id)).toBe("received");
    expect(calls).toBe(0);
  });

  it("resumes a classified item from its stored triage without calling the model again", async () => {
    let calls = 0;
    const w = world();
    w.deps.triage = async () => { calls++; return output(); };
    const id = received(w);
    // classify, then stop: a crash between classification and the proposal
    const item = w.store.getItem(id)!;
    w.store.transition({ id, from: "received", to: "classified", patch: { triage_json: JSON.stringify(output()), project: "web", kind: "bug", issue_title: "Web login fails", issue_body: "b" } });
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(calls).toBe(0);
    expect(state(w, id)).toBe("proposed");
    expect(item.id).toBe(id);
  });

  it("a classified item whose stored triage no longer validates goes to needs_human, with no proposal", async () => {
    const w = world();
    const id = received(w);
    w.store.transition({ id, from: "received", to: "classified", patch: { triage_json: JSON.stringify(output({ project: "gone" })), project: "gone", kind: "bug", issue_title: "t", issue_body: "b" } });
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("needs_human");
    expect(w.slack.posts.every((p) => !p.text.includes(":white_check_mark:"))).toBe(true);
  });
});

describe("sweepOnce: proposal_posting", () => {
  async function stuckPosting(w: World, post: boolean) {
    const id = received(w);
    w.store.transition({ id, from: "received", to: "classified", patch: { triage_json: JSON.stringify(output()), project: "web", kind: "bug", issue_title: "Web login fails", issue_body: "b" } });
    w.store.transition({ id, from: "classified", to: "proposal_posting" });
    if (post) {
      // the proposal reached Slack, but the process died before storing its ts
      await w.slack.postMessage({ channel: CHANNEL, thread_ts: TS, text: `*Proposed*\nRef: \`slack-ref:${CHANNEL}:${TS}\`` });
    }
    return id;
  }

  it("adopts a proposal that already landed, and does not post a second one", async () => {
    const w = world();
    const id = await stuckPosting(w, true);
    const landed = w.slack.posts[0]!.ts;
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("proposed");
    expect(w.store.getItem(id)?.proposal_ts).toBe(landed);
    expect(w.slack.posts).toHaveLength(1);
  });

  it("posts the proposal when none landed", async () => {
    const w = world();
    const id = await stuckPosting(w, false);
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("proposed");
    expect(w.slack.posts).toHaveLength(1);
  });

  it("applies a member's ✅ made in the window before proposal_ts was stored, skipping bots, filing exactly one issue", async () => {
    const w = world({ slack: fakeSlack({ bots: ["U0000NOPE"] }) });
    const id = await stuckPosting(w, true);
    const landed = w.slack.posts[0]!.ts;
    w.slack.reactions.set(`${CHANNEL}|${landed}`, [{ name: "white_check_mark", users: [BOT, "U0000NOPE", APPROVER] }]); // our own bot is skipped; NOPE is a bot (below)
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(w.store.getItem(id)).toMatchObject({ state: "replied", approved_by: APPROVER });
    expect(w.github.calls).toHaveLength(1);
  });

  it("ignores a ✅ that only bots made (our own and another app's), and never lets a bot approve", async () => {
    const w = world({ slack: fakeSlack({ bots: ["U0000NOPE"] }) });
    const id = await stuckPosting(w, true);
    w.slack.reactions.set(`${CHANNEL}|${w.slack.posts[0]!.ts}`, [{ name: "white_check_mark", users: [BOT, "U0000NOPE"] }]);
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("proposed");
    expect(w.github.calls).toHaveLength(0);
  });

  it("a user typing the ref is not mistaken for our own post", async () => {
    const w = world();
    const id = await stuckPosting(w, false);
    w.slack.threadMessages = async () => [{ ts: "1.1", user: AUTHOR, text: `slack-ref:${CHANNEL}:${TS}` }];
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(w.store.getItem(id)?.proposal_ts).not.toBe("1.1");
    expect(w.slack.posts).toHaveLength(1);
  });
});

describe("sweepOnce: proposed, approved, issue_creating, issue_created", () => {
  it("expires a proposal after 7 days, not before", async () => {
    const w = world();
    const id = received(w);
    await processItem(w.deps, id);
    w.clock.t += 7 * 24 * HOUR - 1000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("proposed");
    w.clock.t += 2000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("expired");
  });

  it("resumes an approved item (a crash after approval) with exactly one create", async () => {
    const w = world();
    const a = await approved(w);
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(w.store.getItem(a.id)?.state).toBe("replied");
    expect(w.github.calls).toHaveLength(1);
  });

  it("a sweeper and a live handler racing on one approved item produce one createIssue call", async () => {
    const github = fakeGitHub(undefined, 25);
    const a = world({ github });
    const item = await approved(a);
    a.clock.t += 61_000;
    await Promise.all([sweepOnce(a.deps, noJitter), fileIssue(a.deps, item.id), sweepOnce(a.deps, noJitter)]);
    expect(github.calls).toHaveLength(1);
    expect(a.store.getItem(item.id)?.state).toBe("replied");
  });

  it("a sweeper and a handler on two separate connections to one database make one createIssue call", async () => {
    const { tempDbPath } = await import("../store/helpers.js");
    const path = tempDbPath();
    const github = fakeGitHub(undefined, 25);
    const a = world({ github, path });
    const b = world({ github, path });
    const item = await approved(a);
    a.clock.t += 61_000;
    b.clock.t = a.clock.t;
    await Promise.all([sweepOnce(b.deps, noJitter), fileIssue(a.deps, item.id)]);
    expect(github.calls).toHaveLength(1);
  });

  it("reconciles an issue_creating item through the sweeper", async () => {
    const github = fakeGitHub({ kind: "ambiguous" });
    const w = world({ github });
    const a = await approved(w);
    await fileIssue(w.deps, a.id);
    github.listings.push({ complete: true, matches: [{ number: 31, url: "https://github.com/saksham-ancilar/shopsy-web/issues/31" }] });
    w.clock.t += 3 * MIN;
    await sweepOnce(w.deps, noJitter);
    expect(w.store.getItem(a.id)).toMatchObject({ state: "replied", issue_number: 31 });
    expect(github.calls).toHaveLength(1);
  });

  it("replies for an issue_created item, and never calls create", async () => {
    const github = fakeGitHub();
    const opts: { failOn?: (t: string) => boolean } = { failOn: (t) => t.includes("issues/7") };
    const w = world({ github, slack: fakeSlack(opts) });
    const a = await approved(w);
    await fileIssue(w.deps, a.id);
    expect(state(w, a.id)).toBe("issue_created");
    opts.failOn = undefined; // Slack recovers
    w.clock.t += 10 * MIN;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, a.id)).toBe("replied");
    expect(github.calls).toHaveLength(1);
    expect(github.finds).toHaveLength(0);
  });

  it("does not touch an item another worker holds a lease on", async () => {
    const w = world();
    const a = await approved(w);
    w.store.claim({ id: a.id, state: "approved", now: w.clock.t, until: w.clock.t + 10 * MIN });
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(w.github.calls).toHaveLength(0);
    expect(state(w, a.id)).toBe("approved");
  });
});

describe("failure accounting (plan section 9)", () => {
  it("an outage does not count, backs off 30s, and is retried when due", async () => {
    let fail = true;
    const w = world();
    w.deps.triage = async () => { if (fail) throw new TriageFailed("rate_limited"); return output(); };
    const id = received(w);
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(w.store.getItem(id)).toMatchObject({ state: "received", attempts: 0, outages: 1 });
    expect(w.store.getItem(id)!.next_attempt_at).toBe(w.clock.t + 30_000);

    fail = false;
    w.clock.t += 10_000; // not due yet
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("received");
    w.clock.t += 25_000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, id)).toBe("proposed");
  });

  it("counters and the backoff reset when an item makes progress, so a later state starts clean", async () => {
    let fail = 4;
    const w = world();
    w.deps.triage = async () => { if (fail-- > 0) throw new TriageFailed("timeout"); return output(); };
    const id = received(w);
    for (let i = 0; i < 5; i++) {
      w.clock.t = Math.max(w.clock.t, w.store.getItem(id)!.next_attempt_at ?? 0) + 61_000;
      await sweepOnce(w.deps, noJitter);
    }
    expect(state(w, id)).toBe("proposed");
    expect(w.store.getItem(id)).toMatchObject({ attempts: 0, outages: 0, next_attempt_at: null, last_error: null });
  });

  it("a stall that recorded no error is an outage, never counted against the item by an old error", async () => {
    const w = world();
    const id = received(w);
    w.store.update({ id, state: "received", patch: { last_error: "error:old", attempts: 0 } });
    w.deps.triage = async () => { throw new TriageFailed("timeout"); };
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(w.store.getItem(id)).toMatchObject({ attempts: 0, outages: 1 });
  });

  it("backoff doubles and is capped at 15 minutes", async () => {
    const w = world();
    w.deps.triage = async () => { throw new TriageFailed("unavailable"); };
    const id = received(w);
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      w.clock.t = Math.max(w.clock.t, (w.store.getItem(id)!.next_attempt_at ?? 0)) + 61_000;
      await sweepOnce(w.deps, noJitter);
      waits.push(w.store.getItem(id)!.next_attempt_at! - w.clock.t);
    }
    expect(waits.slice(0, 5)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
    expect(Math.max(...waits)).toBe(15 * MIN);
    expect(w.store.getItem(id)?.attempts).toBe(0); // outages never count
  });

  it("five counted failures park the item with a thread note", async () => {
    const err = Object.assign(new Error("x"), { data: { error: "channel_not_found" } });
    const slack = fakeSlack({ failOn: (t) => t.includes("drafted a GitHub issue"), failError: err });
    const w = world({ slack });
    const id = received(w);
    for (let i = 0; i < 6 && state(w, id) !== "needs_human"; i++) {
      w.clock.t = Math.max(w.clock.t, w.store.getItem(id)!.next_attempt_at ?? 0) + 61_000;
      await sweepOnce(w.deps, noJitter);
    }
    expect(state(w, id)).toBe("needs_human");
    expect(w.store.getItem(id)).toMatchObject({ attempts: 5, last_error: "retry_limit" });
  });

  it("24 hours since received parks an item even when every failure was an outage", async () => {
    const w = world();
    w.deps.triage = async () => { throw new TriageFailed("timeout"); };
    const id = received(w);
    w.clock.t += 25 * HOUR;
    await sweepOnce(w.deps, noJitter);
    expect(w.store.getItem(id)).toMatchObject({ state: "needs_human", last_error: "timeout_24h" });
  });

  it("issue_created keeps retrying its reply forever and never parks, with zero create calls", async () => {
    const github = fakeGitHub();
    const slack = fakeSlack({ failOn: (t) => t.includes("issues/7") });
    const w = world({ github, slack });
    const a = await approved(w);
    await fileIssue(w.deps, a.id);
    for (let i = 0; i < 12; i++) {
      w.clock.t = Math.max(w.clock.t, w.store.getItem(a.id)!.next_attempt_at ?? 0) + 61_000 + 25 * HOUR * (i === 6 ? 1 : 0);
      await sweepOnce(w.deps, noJitter);
    }
    expect(state(w, a.id)).toBe("issue_created");
    expect(github.calls).toHaveLength(1);
    expect(github.finds).toHaveLength(0);
  });

  it("an unexpected error in one item is counted against it and does not stop the rest of the tick", async () => {
    const w = world();
    const first = received(w, "1700000000.000100");
    const second = received(w, "1700000001.000100");
    let n = 0;
    w.deps.triage = async () => { if (n++ === 0) throw new Error("boom"); return output(); };
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    expect(state(w, second)).toBe("proposed");
    expect(w.store.getItem(first)?.attempts).toBe(1); // an unknown error is the item's or our fault, not an outage
    expect(w.store.getItem(first)?.lease_until).toBeNull();
  });
});

describe("sweepOnce: review fixes", () => {
  it("backoff is measured from when the item failed, not from when the pass began", async () => {
    const w = world();
    const failedAt: number[] = [];
    w.deps.triage = async () => { w.clock.t += 10 * MIN; failedAt.push(w.clock.t); throw new TriageFailed("rate_limited"); }; // a slow, failing call
    const ids = [received(w, "1700000000.000100"), received(w, "1700000000.000200")];
    w.clock.t += 61_000;
    await sweepOnce(w.deps, noJitter);
    ids.forEach((id, i) => expect(w.store.getItem(id)!.next_attempt_at).toBe(failedAt[i]! + 30_000));
  });

  it("stops between items when asked, leaving the rest for the next pass", async () => {
    const w = world();
    const ids = [received(w, "1700000000.000100"), received(w, "1700000000.000200")];
    w.clock.t += 61_000;
    let calls = 0;
    await sweepOnce(w.deps, { ...noJitter, stopped: () => calls++ > 0 });
    expect(ids.map((id) => state(w, id))).toEqual(["proposed", "received"]);
  });

  it("at startup, a proposed item whose approval was lost to a crash is approved from the reaction Slack still holds", async () => {
    const w = world();
    const run = persist(w.deps, msgBody({ ts: TS }));
    await run!();
    const id = w.store.getByMessage(CHANNEL, TS)!.id;
    const proposalTs = w.store.getItem(id)!.proposal_ts!;
    expect(state(w, id)).toBe("proposed");
    w.slack.reactions.set(`${CHANNEL}|${proposalTs}`, [{ name: "white_check_mark", users: [APPROVER] }]);
    w.clock.t += 1000;
    await sweepOnce(w.deps, { ...noJitter, startupBefore: w.clock.t });
    expect(w.store.getItem(id)).toMatchObject({ state: "replied", approved_by: APPROVER });
    expect(w.github.calls).toHaveLength(1);
    await sweepOnce(w.deps, { ...noJitter, startupBefore: w.clock.t });
    expect(w.github.calls).toHaveLength(1);
  });

  it("a proposed item without a reaction, or one that arrived after startup, is left alone", async () => {
    const w = world();
    const run = persist(w.deps, msgBody({ ts: TS }));
    await run!();
    const id = w.store.getByMessage(CHANNEL, TS)!.id;
    const proposalTs = w.store.getItem(id)!.proposal_ts!;
    w.slack.reactions.set(`${CHANNEL}|${proposalTs}`, [{ name: "white_check_mark", users: [APPROVER] }]);
    await sweepOnce(w.deps, { ...noJitter, startupBefore: w.clock.t }); // updated_at is not before startup
    expect(state(w, id)).toBe("proposed");
    expect(w.github.calls).toHaveLength(0);
  });
});

