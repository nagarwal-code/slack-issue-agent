import { describe, expect, it } from "vitest";
import { buildIssueBody } from "../../src/github/index.js";
import { loadRegistry } from "../../src/registry.js";
import { parseSettings } from "../../src/slack/settings.js";
import { applyExistingApproval, persist, persistChecked, type Deps } from "../../src/slack/handlers.js";
import { sweepOnce } from "../../src/recovery/sweep.js";
import { openStore } from "../../src/store/store.js";
import { tempDbPath } from "../store/helpers.js";
import { fakeAssistant, APPROVER, APPROVER2, AUTHOR, BOT, CHANNEL, MEMBER3, OTHER_BOT, fakeGitHub, fakeLog, fakeSlack, msgBody, output, reactionBody } from "./fakes.js";

const registry = loadRegistry("registry.json");

function setup(o: { slack?: ReturnType<typeof fakeSlack>; github?: ReturnType<typeof fakeGitHub> } = {}) {
  const store = openStore(tempDbPath());
  const github = o.github ?? fakeGitHub();
  const slack = o.slack ?? fakeSlack();
  const log = fakeLog();
  const deps: Deps = { store, slack, github, registry, settings: { channels: [CHANNEL] }, assistant: fakeAssistant(), botUserId: BOT, log, now: () => 1_000, triage: async () => output(), recheck: new Set<number>() };
  // Every event goes through persistChecked, the entry point main.ts wires to the receiver.
  const run = async (body: unknown) => {
    const job = await persistChecked(deps, body);
    await job?.();
    return job;
  };
  return { deps, store, github, slack, log, run };
}
const proposedBy = async (s: ReturnType<typeof setup>, user: string, ts = "1700000000.000100") => {
  await s.run(msgBody({ ts, user }));
  const item = s.store.getByMessage(CHANNEL, ts)!;
  return { id: item.id, proposalTs: s.store.getItem(item.id)!.proposal_ts! };
};

describe("settings: the channel allowlist is the only gate", () => {
  it("accepts channels alone", () => expect(parseSettings({ channels: ["C0123456789"] })).toEqual({ channels: ["C0123456789"] }));
  it.each([
    ["no channels", { channels: [] }],
    ["no channels key", {}],
    ["a leftover approvers list, which would otherwise look like a restriction that no longer exists", { channels: ["C0123456789"], approvers: ["U0123456789"] }],
  ])("rejects %s", (_n, raw) => expect(() => parseSettings(raw)).toThrow());
});

describe("any human member can submit", () => {
  it("triages messages from several members, none of them listed anywhere, each recorded under its own author", async () => {
    const s = setup();
    await s.run(msgBody({ ts: "1700000000.000100", user: AUTHOR }));
    await s.run(msgBody({ ts: "1700000001.000100", user: APPROVER2 }));
    await s.run(msgBody({ ts: "1700000002.000100", user: MEMBER3 }));
    expect([1, 2, 3].map((i) => s.store.getItem(i)?.author)).toEqual([AUTHOR, APPROVER2, MEMBER3]);
    expect([1, 2, 3].map((i) => s.store.getItem(i)?.state)).toEqual(["proposed", "proposed", "proposed"]);
    expect(s.github.calls).toHaveLength(0); // nothing is filed without an approval
  });

  it("still drops a member's message outside the allowlisted channel, and bot messages inside it", async () => {
    const s = setup();
    await s.run(msgBody({ channel: "C0000099Z", user: MEMBER3 }));
    await s.run(msgBody({ ts: "1700000001.000100", user: BOT }));
    await s.run(msgBody({ ts: "1700000002.000100", user: OTHER_BOT, extra: { bot_id: "B2" } }));
    await s.run(msgBody({ ts: "1700000003.000100", user: OTHER_BOT, extra: { subtype: "bot_message" } }));
    expect(s.store.countItems()).toBe(0);
  });
});

describe("any human member can approve", () => {
  it.each([
    ["a member who is not the author", APPROVER],
    ["a different member again", MEMBER3],
    ["the author themselves", AUTHOR],
  ])("%s approves, and the author and the approver are recorded separately", async (_n, approver) => {
    const s = setup();
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    await s.run(reactionBody({ ts: proposalTs, user: approver }));
    expect(s.store.getItem(id)).toMatchObject({ author: AUTHOR, approved_by: approver, state: "replied" });
    expect(s.github.calls).toHaveLength(1);
    expect(s.github.calls[0]).toMatchObject({ owner: "saksham-ancilar", repo: "shopsy-web", assignee: "nagarwal-code", title: "Web login fails" });
    expect(s.github.calls[0]!.body).toBe(buildIssueBody({ channel: CHANNEL, ts: "1700000000.000100", original: "login is broken on the web", summary: "Users cannot log in on web." }));
  });

  it("two members approving at once produce one createIssue call, credited to the first", async () => {
    const s = setup({ github: fakeGitHub(undefined, 25) });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    await Promise.all([s.run(reactionBody({ ts: proposalTs, user: APPROVER })), s.run(reactionBody({ ts: proposalTs, user: MEMBER3 }))]);
    expect(s.github.calls).toHaveLength(1);
    expect(s.store.getItem(id)!.approved_by).toBe(APPROVER);
  });

  it("a member's ✅ outside the allowlisted channel, with the wrong emoji, or on something that is not a proposal changes nothing", async () => {
    const s = setup();
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    await s.run(reactionBody({ ts: proposalTs, user: MEMBER3, channel: "C0000099Z" }));
    await s.run(reactionBody({ ts: proposalTs, user: MEMBER3, reaction: "+1" }));
    await s.run(reactionBody({ ts: "1700000000.000100", user: MEMBER3 })); // the original message, not the bot's proposal
    expect(s.store.getItem(id)).toMatchObject({ state: "proposed", approved_by: null });
    expect(s.github.calls).toHaveLength(0);
  });
});

describe("bots never approve", () => {
  it("our own ✅ is ignored, even if the lookup would call it a person (no Slack call, no event consumed)", async () => {
    const s = setup();
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    expect(await persistChecked(s.deps, reactionBody({ ts: proposalTs, user: BOT }))).toBeUndefined();
    expect(s.store.getItem(id)).toMatchObject({ state: "proposed", approved_by: null });
    expect(s.log.reasons()).toContain("own_reaction");
  });

  it("another app's ✅ is ignored before it is persisted, so it consumes no event id and a member can still approve", async () => {
    const s = setup({ slack: fakeSlack({ bots: [OTHER_BOT] }) });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    expect(await s.run(reactionBody({ ts: proposalTs, user: OTHER_BOT, eventId: "EvBot" }))).toBeUndefined();
    expect(s.store.getItem(id)).toMatchObject({ state: "proposed", approved_by: null });
    expect(s.log.reasons()).toContain("not_a_human");
    expect(s.store.recordEvent({ eventId: "EvBot", teamId: "T1", type: "reaction_added" })).toBe(true); // never recorded
    await s.run(reactionBody({ ts: proposalTs, user: APPROVER }));
    expect(s.store.getItem(id)).toMatchObject({ state: "replied", approved_by: APPROVER });
    expect(s.github.calls).toHaveLength(1);
  });

  it("a transient lookup failure throws, so the receiver does not ack and Slack redelivers; nothing is approved", async () => {
    const s = setup({ slack: fakeSlack({ lookupError: new Error("slack down") }) });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    await expect(persistChecked(s.deps, reactionBody({ ts: proposalTs, user: APPROVER }))).rejects.toThrow("slack down");
    expect(s.store.getItem(id)).toMatchObject({ state: "proposed", approved_by: null });
    expect(s.github.calls).toHaveLength(0);
  });

  it("a permanent lookup failure (missing users:read) drops the reaction and fails closed instead of approving", async () => {
    const lookupError = Object.assign(new Error("slack"), { data: { error: "missing_scope" } });
    const s = setup({ slack: fakeSlack({ lookupError }) });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    expect(await s.run(reactionBody({ ts: proposalTs, user: APPROVER }))).toBeUndefined();
    expect(s.store.getItem(id)).toMatchObject({ state: "proposed", approved_by: null });
    expect(s.log.reasons()).toContain("human_check_failed");
    expect(s.github.calls).toHaveLength(0);
  });

  it("does no lookup for events that cannot approve anything (messages, other emoji, other channels)", async () => {
    let lookups = 0;
    const slack = fakeSlack();
    const isHuman = slack.isHuman;
    slack.isHuman = async (u) => (lookups++, isHuman(u));
    const s = setup({ slack });
    const { proposalTs } = await proposedBy(s, AUTHOR);
    await s.run(reactionBody({ ts: proposalTs, user: APPROVER, reaction: "+1" }));
    await s.run(reactionBody({ ts: proposalTs, user: APPROVER, channel: "C0000099Z" }));
    expect(lookups).toBe(0);
  });
});

describe("the human check cannot be skipped or abused", () => {
  const countLookups = (slack: ReturnType<typeof fakeSlack>) => {
    const calls: string[] = [];
    const real = slack.isHuman;
    slack.isHuman = async (u) => (calls.push(u), real(u));
    return calls;
  };

  it("persist() alone never approves: a reaction is inert unless it went through persistChecked", async () => {
    const s = setup();
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    expect(persist(s.deps, reactionBody({ ts: proposalTs, user: OTHER_BOT }))).toBeUndefined();
    expect(persist(s.deps, reactionBody({ ts: proposalTs, user: APPROVER }))).toBeUndefined();
    expect(s.store.getItem(id)).toMatchObject({ state: "proposed", approved_by: null });
    expect(s.log.reasons()).toContain("reaction_not_verified");
  });

  it("a valid ✅ costs exactly one lookup; own bot, wrong emoji, other channel, non-proposals and settled proposals cost none", async () => {
    const slack = fakeSlack();
    const calls = countLookups(slack);
    const s = setup({ slack });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    await s.run(msgBody({ ts: "1700000009.000100", user: MEMBER3 })); // a message event: no lookup
    await s.run(reactionBody({ ts: proposalTs, user: BOT }));
    await s.run(reactionBody({ ts: proposalTs, user: APPROVER, reaction: "+1" }));
    await s.run(reactionBody({ ts: proposalTs, user: APPROVER, channel: "C0000099Z" }));
    await s.run(reactionBody({ ts: "1700000000.000100", user: APPROVER })); // the original message, not a proposal
    expect(calls).toEqual([]);
    await s.run(reactionBody({ ts: proposalTs, user: APPROVER }));
    expect(calls).toEqual([APPROVER]);
    await s.run(reactionBody({ ts: proposalTs, user: MEMBER3 })); // already filed: a second ✅ costs no lookup either
    expect(calls).toEqual([APPROVER]);
    expect(s.store.getItem(id)).toMatchObject({ state: "replied", approved_by: APPROVER });
    expect(s.github.calls).toHaveLength(1);
  });

  it("the same event delivered twice while the first is still waiting on the lookup approves once", async () => {
    let release!: () => void;
    const gate = new Promise<boolean>((r) => (release = () => r(true)));
    const slack = fakeSlack();
    slack.isHuman = () => gate; // both deliveries wait on the same slow lookup
    const s = setup({ slack });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    const body = reactionBody({ ts: proposalTs, user: APPROVER, eventId: "EvDup" });
    const a = persistChecked(s.deps, body);
    const b = persistChecked(s.deps, body);
    await new Promise((r) => setTimeout(r, 0));
    release();
    const [ja, jb] = await Promise.all([a, b]);
    await Promise.all([ja?.(), jb?.()]);
    expect([ja, jb].filter(Boolean)).toHaveLength(1);
    expect(s.github.calls).toHaveLength(1);
    expect(s.store.getItem(id)!.approved_by).toBe(APPROVER);
  });

  it("USLACKBOT messages are not items", async () => {
    const s = setup();
    await s.run(msgBody({ user: "USLACKBOT" }));
    expect(s.store.countItems()).toBe(0);
  });
});

describe("a transient lookup failure never loses a legitimate approval", () => {
  const down = () => ({ lookupError: new Error("slack down") as Error | undefined });

  it("the failed event is not acked, and the sweeper still applies the member's ✅ once Slack is back: one issue", async () => {
    const o = down();
    const s = setup({ slack: fakeSlack(o) });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    s.slack.reactions.set(`${CHANNEL}|${proposalTs}`, [{ name: "white_check_mark", users: [APPROVER] }]); // what Slack still shows
    await expect(persistChecked(s.deps, reactionBody({ ts: proposalTs, user: APPROVER }))).rejects.toThrow("slack down");
    expect(s.deps.recheck).toEqual(new Set([id]));
    await sweepOnce(s.deps, { random: () => 0 }); // still down: nothing approved, still queued
    expect(s.store.getItem(id)).toMatchObject({ state: "proposed", approved_by: null });
    expect(s.deps.recheck).toEqual(new Set([id]));
    o.lookupError = undefined; // Slack is back
    await sweepOnce(s.deps, { random: () => 0 });
    expect(s.store.getItem(id)).toMatchObject({ state: "replied", approved_by: APPROVER, author: AUTHOR });
    expect(s.github.calls).toHaveLength(1);
    expect(s.deps.recheck?.size).toBe(0);
  });

  it("startup recovery that hits a transient failure is retried by the sweeper, not forgotten", async () => {
    const o = down();
    const s = setup({ slack: fakeSlack(o) });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    s.slack.reactions.set(`${CHANNEL}|${proposalTs}`, [{ name: "white_check_mark", users: [BOT, MEMBER3] }]);
    await applyExistingApproval(s.deps, id);
    expect(s.store.getItem(id)!.state).toBe("proposed");
    expect(s.deps.recheck).toEqual(new Set([id]));
    o.lookupError = undefined;
    await sweepOnce(s.deps, { random: () => 0 });
    expect(s.store.getItem(id)).toMatchObject({ state: "replied", approved_by: MEMBER3 });
    expect(s.github.calls).toHaveLength(1);
  });

  it("a rechecked item that was approved or settled meanwhile is dropped from the queue and files nothing more", async () => {
    const o = down();
    const s = setup({ slack: fakeSlack(o) });
    const { id, proposalTs } = await proposedBy(s, AUTHOR);
    await expect(persistChecked(s.deps, reactionBody({ ts: proposalTs, user: APPROVER }))).rejects.toThrow();
    o.lookupError = undefined;
    await s.run(reactionBody({ ts: proposalTs, user: MEMBER3 })); // someone else approves in the meantime
    await sweepOnce(s.deps, { random: () => 0 });
    expect(s.deps.recheck?.size).toBe(0);
    expect(s.github.calls).toHaveLength(1);
    expect(s.store.getItem(id)!.approved_by).toBe(MEMBER3);
  });

  it("a permanent failure is dropped and not queued for ever", async () => {
    const lookupError = Object.assign(new Error("slack"), { data: { error: "missing_scope" } });
    const s = setup({ slack: fakeSlack({ lookupError }) });
    const { proposalTs } = await proposedBy(s, AUTHOR);
    await s.run(reactionBody({ ts: proposalTs, user: APPROVER }));
    expect(s.deps.recheck?.size).toBe(0);
  });
});
