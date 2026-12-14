import { describe, expect, it } from "vitest";
import { sweepOnce } from "../../src/recovery/sweep.js";
import { persist, persistChecked, processItem } from "../../src/slack/handlers.js";
import { DELAY_NOTICE } from "../../src/slack/text.js";
import { TriageFailed } from "../../src/triage/triage.js";
import { MIN, world, type World } from "../recovery/helpers.js";
import { APPROVER, CHANNEL, fakeSlack, msgBody, output, reactionBody } from "./fakes.js";

const TS = "1700000000.000100";
const noJitter = { random: () => 0.5 };
const limited = () => new TriageFailed("rate_limited");

// Triage fails with the given errors in turn, then succeeds. Every call is counted.
function failing(w: World, ...errors: TriageFailed[]) {
  const calls = { n: 0 };
  w.deps.triage = async () => {
    const e = errors[calls.n++];
    if (e) throw e;
    return output();
  };
  return calls;
}
const item = (w: World) => w.store.getByMessage(CHANNEL, TS)!;
const notices = (w: World) => w.slack.posts.filter((p) => p.text === DELAY_NOTICE);
async function sweepAfter(w: World, ms: number) {
  w.clock.t += ms;
  await sweepOnce(w.deps, noJitter);
}

describe("rate-limited triage notice", () => {
  it("posts one notice in the report's thread, and none on later rate-limited retries", async () => {
    const w = world();
    const calls = failing(w, limited(), limited(), limited());
    await persist(w.deps, msgBody({ ts: TS }))!();
    expect(w.slack.posts).toEqual([expect.objectContaining({ channel: CHANNEL, thread_ts: TS, text: DELAY_NOTICE })]);
    for (let i = 0; i < 2; i++) await sweepAfter(w, 20 * MIN);
    expect(calls.n).toBe(3);
    expect(notices(w)).toHaveLength(1);
    expect(item(w)).toMatchObject({ state: "received", last_error: "outage:triage_rate_limited" });
  });

  it("leaves retry and backoff exactly as without a notice", async () => {
    const runs = await Promise.all(
      [true, false].map(async (noticeWorks) => {
        const w = world({ slack: fakeSlack({ failOn: noticeWorks ? () => false : (t) => t === DELAY_NOTICE }) });
        failing(w, limited(), limited());
        await persist(w.deps, msgBody({ ts: TS }))!();
        await sweepAfter(w, 20 * MIN);
        const { attempts, outages, next_attempt_at, state, last_error } = item(w);
        return { attempts, outages, next_attempt_at, state, last_error };
      }),
    );
    expect(runs[0]).toEqual(runs[1]);
    expect(runs[0]).toMatchObject({ attempts: 0, outages: 1, state: "received" });
  });

  it("when triage later succeeds, the usual proposal follows and ✅ files exactly one issue", async () => {
    const w = world();
    failing(w, limited());
    await persist(w.deps, msgBody({ ts: TS }))!();
    await sweepAfter(w, 20 * MIN);
    expect(item(w).state).toBe("proposed");
    expect(w.slack.posts.map((p) => p.text === DELAY_NOTICE ? "notice" : p.ref)).toEqual(["notice", `slack-ref:${CHANNEL}:${TS}`]);
    expect(w.github.calls).toHaveLength(0);
    await (await persistChecked(w.deps, reactionBody({ ts: item(w).proposal_ts!, user: APPROVER })))!();
    await sweepOnce(w.deps, noJitter);
    expect(w.github.calls).toHaveLength(1);
  });

  it("a ✅ on the notice itself creates nothing", async () => {
    const w = world();
    failing(w, limited());
    await persist(w.deps, msgBody({ ts: TS }))!();
    await persistChecked(w.deps, reactionBody({ ts: notices(w)[0]!.ts, user: APPROVER }));
    expect(item(w).approved_by).toBeNull();
    expect(w.github.calls).toHaveLength(0);
  });

  it("two runs rate-limited at the same time post one notice", async () => {
    const w = world();
    failing(w, limited(), limited());
    persist(w.deps, msgBody({ ts: TS }));
    await Promise.all([processItem(w.deps, item(w).id), processItem(w.deps, item(w).id)]);
    expect(notices(w)).toHaveLength(1);
  });

  it("a notice that fails to post is logged and never retried", async () => {
    const w = world({ slack: fakeSlack({ failOn: (t) => t === DELAY_NOTICE }) });
    failing(w, limited(), limited());
    await persist(w.deps, msgBody({ ts: TS }))!();
    await sweepAfter(w, 20 * MIN);
    expect(w.log.reasons().filter((r) => r === "slack_post_failed")).toHaveLength(1);
    expect(w.slack.posts).toHaveLength(0);
  });

  it.each(["timeout", "unavailable"] as const)("a %s outage gets no notice (only rate limits do)", async (reason) => {
    const w = world();
    failing(w, new TriageFailed(reason));
    await persist(w.deps, msgBody({ ts: TS }))!();
    expect(w.slack.posts).toHaveLength(0);
    expect(item(w).last_error).toBe(`outage:triage_${reason}`);
  });

  it("is brief, mentions nobody and shows no internal detail", () => {
    expect(DELAY_NOTICE).not.toMatch(/<@|<!|groq|rate|limit|triage|token|retry|error/i);
    expect(DELAY_NOTICE.length).toBeLessThan(200);
  });
});
