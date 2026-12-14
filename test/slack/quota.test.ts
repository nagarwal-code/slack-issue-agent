import { describe, expect, it } from "vitest";
import { sweepOnce } from "../../src/recovery/sweep.js";
import { persistChecked } from "../../src/slack/handlers.js";
import { APPROVER, APPROVER2, AUTHOR, CHANNEL, MEMBER3, fakeGitHub, fakeSlack, msgBody, reactionBody } from "./fakes.js";
import { MIN, world, type World } from "../recovery/helpers.js";
import { tempDbPath } from "../store/helpers.js";

const HOUR = 60 * MIN;
const noJitter = { random: () => 0.5 };
let n = 0;
const nextTs = () => `1700000${String(++n).padStart(3, "0")}.000100`;

// Posts a message as `author`, then has `approver` react. Returns the item id after the live filing job has run.
async function file(w: World, approver: string, author = AUTHOR) {
  const ts = nextTs();
  await persistChecked(w.deps, msgBody({ ts, user: author }))?.then((j) => j?.());
  const item = w.store.getByMessage(CHANNEL, ts)!;
  const job = await persistChecked(w.deps, reactionBody({ ts: w.store.getItem(item.id)!.proposal_ts!, user: approver, eventId: `Ev${ts}` }));
  await job?.();
  return item.id;
}
const state = (w: World, id: number) => w.store.getItem(id)!.state;
const NOTE = /reached the limit of \d+ issues filed in the last hour/;
const notes = (w: World) => w.slack.posts.filter((p) => NOTE.test(p.text));

describe("5 issues per approving user per hour, applied at issue creation only", () => {
  it("files the first 5 approved by one member and holds the 6th: 5 createIssue calls, the 6th stays approved and is told once", async () => {
    const w = world();
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push(await file(w, APPROVER));
    expect(ids.slice(0, 5).map((id) => state(w, id))).toEqual(Array(5).fill("replied"));
    expect(state(w, ids[5]!)).toBe("approved");
    expect(w.github.calls).toHaveLength(5);
    expect(notes(w)).toHaveLength(1);
    expect(w.store.getItem(ids[5]!)).toMatchObject({ approved_by: APPROVER, author: AUTHOR, first_create_at: null });
    expect(w.log.reasons()).toContain("user_rate_limited");
  });

  it("does not limit submission or triage: 20 messages from one member are all proposed, and nothing is filed without approval", async () => {
    const w = world();
    for (let i = 0; i < 20; i++) await persistChecked(w.deps, msgBody({ ts: nextTs(), user: AUTHOR }))?.then((j) => j?.());
    expect(w.store.countItems()).toBe(20);
    expect(w.github.calls).toHaveLength(0);
    expect(notes(w)).toHaveLength(0);
  });

  it("is per approving member: a second member can approve their own 5 while the first is held, whoever wrote the messages", async () => {
    const w = world();
    for (let i = 0; i < 5; i++) await file(w, APPROVER, AUTHOR);
    const held = await file(w, APPROVER, MEMBER3);
    expect(state(w, held)).toBe("approved");
    for (let i = 0; i < 5; i++) expect(state(w, await file(w, APPROVER2, AUTHOR))).toBe("replied");
    expect(w.github.calls).toHaveLength(10);
  });

  it("boundary: a held approval files itself once the oldest slot is exactly an hour old, not a millisecond before", async () => {
    const w = world();
    const t0 = w.clock.t;
    const first = await file(w, APPROVER);
    for (let i = 0; i < 4; i++) { w.clock.t += 10; await file(w, APPROVER); }
    w.clock.t = t0 + 100;
    const held = await file(w, APPROVER);
    expect(state(w, held)).toBe("approved");
    w.clock.t = t0 + HOUR - 1;
    await sweepOnce(w.deps, noJitter); // due or not, the window has not opened
    expect(state(w, held)).toBe("approved");
    expect(w.github.calls).toHaveLength(5);
    w.clock.t = t0 + HOUR + 20 * MIN; // past the backoff and the window
    await sweepOnce(w.deps, noJitter);
    expect(state(w, held)).toBe("replied");
    expect(w.github.calls).toHaveLength(6);
    expect(state(w, first)).toBe("replied");
    expect(notes(w)).toHaveLength(1); // the sweeper's retries add no second note
  });

  it("a held approval never creates before its turn however often the sweeper runs, and it is not counted as a failure", async () => {
    const w = world();
    for (let i = 0; i < 5; i++) await file(w, APPROVER);
    const held = await file(w, APPROVER);
    for (let i = 0; i < 12; i++) { w.clock.t += 4 * MIN; await sweepOnce(w.deps, noJitter); }
    expect(w.github.calls).toHaveLength(5);
    expect(w.store.getItem(held)).toMatchObject({ state: "approved", attempts: 0 }); // outages back off, they never reach retry_limit
  });

  it("a definite GitHub refusal does not consume a slot", async () => {
    const w = world({ github: fakeGitHub({ kind: "failed", status: 422 }) });
    for (let i = 0; i < 6; i++) expect(state(w, await file(w, APPROVER))).toBe("failed");
    expect(w.github.calls).toHaveLength(6); // never rate limited: refused creations are not creations
  });

  it("six approvals racing on two connections to one database file produce exactly 5 createIssue calls", async () => {
    const path = tempDbPath();
    const github = fakeGitHub(undefined, 20);
    const slack = fakeSlack(); // one Slack for both: separate fakes would hand out the same proposal timestamps
    const a = world({ path, github, slack });
    const b = world({ path, github, slack });
    const reactions: { w: World; proposalTs: string }[] = [];
    for (let i = 0; i < 8; i++) {
      const w = i % 2 ? b : a;
      const ts = nextTs();
      await persistChecked(w.deps, msgBody({ ts, user: AUTHOR }))?.then((j) => j?.());
      reactions.push({ w, proposalTs: w.store.getItem(w.store.getByMessage(CHANNEL, ts)!.id)!.proposal_ts! });
    }
    const jobs = await Promise.all(reactions.map(({ w, proposalTs }, i) => persistChecked(w.deps, reactionBody({ ts: proposalTs, user: APPROVER, eventId: `EvRace${i}` }))));
    await Promise.all(jobs.map((j) => j?.()));
    expect(github.calls).toHaveLength(5);
    const states = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => a.store.getItem(id)!.state);
    expect(states.filter((s) => s === "replied")).toHaveLength(5);
    expect(states.filter((s) => s === "approved")).toHaveLength(3);
  });
});
