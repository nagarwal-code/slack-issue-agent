import { describe, expect, it } from "vitest";
import { catchUp } from "../../src/recovery/catchup.js";
import { sweepOnce } from "../../src/recovery/sweep.js";
import { mentionedUsers } from "../../src/slack/ask.js";
import { persist, persistChecked } from "../../src/slack/handlers.js";
import { approved, MIN, world, type World } from "../recovery/helpers.js";
import { APPROVER, BOT, CHANNEL, MEMBER3, OTHER_BOT, fakeAssistant, msgBody, output, reactionBody } from "./fakes.js";

const TS = "1700000000.000100";
const REPLY_TS = "1700000050.000200";
const at = (id: string) => `<@${id}>`;
const noJitter = { random: () => 0.5 };

// Slack's structured form of a message: rich_text blocks whose `user` elements carry the mentioned user ids.
const userEl = (id: string) => ({ type: "user", user_id: id });
const textEl = (text: string) => ({ type: "text", text });
const richText = (...elements: unknown[]) => [{ type: "rich_text", block_id: "b1", elements: [{ type: "rich_text_section", elements }] }];

// Every model call and every write is counted, so "ignored" means: no triage, no assistant, no post, no issue, nothing stored.
function counted(w: World) {
  const triage = { n: 0 };
  w.deps.triage = async () => (triage.n++, output());
  const assistant = (w.deps.assistant = fakeAssistant({ intent: "question", issue_counts: false, answer: "Here is how that works." }));
  return { triage, assistant };
}
const send = (w: World, text: string, o: { ts?: string; user?: string; blocks?: unknown; thread_ts?: string } = {}) =>
  persist(w.deps, msgBody({ ts: o.ts ?? TS, text, user: o.user, extra: { ...(o.blocks ? { blocks: o.blocks } : {}), ...(o.thread_ts ? { thread_ts: o.thread_ts } : {}) } }));

function expectIgnored(w: World, c: ReturnType<typeof counted>, job: unknown, ts = TS) {
  expect(job).toBeUndefined(); // no job: nothing can run later either
  expect(c.triage.n).toBe(0);
  expect(c.assistant.questions).toHaveLength(0);
  expect(w.slack.posts).toHaveLength(0);
  expect(w.github.calls).toHaveLength(0);
  expect(w.store.getByMessage(CHANNEL, ts)).toBeUndefined();
}

describe("mentionedUsers", () => {
  it("reads user ids from rich_text blocks at any depth: sections, lists and quotes", () => {
    const blocks = [{
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: [userEl("U1"), textEl(" hi")] },
        { type: "rich_text_list", elements: [{ type: "rich_text_section", elements: [userEl("U2")] }] },
        { type: "rich_text_quote", elements: [userEl("W3")] },
      ],
    }];
    expect([...mentionedUsers("hi", blocks)].sort()).toEqual(["U1", "U2", "W3"]);
  });

  it("also reads Slack's <@ID> mention tokens from the text, with or without a label", () => {
    expect([...mentionedUsers(`${at("U1")} and <@U2|alice>`, undefined)].sort()).toEqual(["U1", "U2"]);
  });

  it("ignores malformed or non-user block elements", () => {
    const blocks = [null, 7, "x", { type: "user" }, { type: "user", user_id: 5 }, { type: "usergroup", usergroup_id: "S1" }, { type: "broadcast", range: "here" }];
    expect(mentionedUsers("no mentions <!here>", blocks).size).toBe(0);
  });
});

describe("messages that mention anyone but our bot are ignored before any model call", () => {
  it("only our bot mentioned: processed normally (answered once)", async () => {
    const w = world();
    const c = counted(w);
    await send(w, `${at(BOT)} Explain your architecture.`, { blocks: richText(userEl(BOT), textEl(" Explain your architecture.")) })!();
    expect(c.assistant.questions).toEqual(["Explain your architecture."]);
    expect(w.slack.posts).toHaveLength(1);
  });

  it("our bot mentioned twice and nobody else: still processed", async () => {
    const w = world();
    const c = counted(w);
    await send(w, `${at(BOT)} what can you do? ${at(BOT)}`)!();
    expect(c.assistant.questions).toHaveLength(1);
    expect(w.slack.posts).toHaveLength(1);
  });

  it.each([
    ["our bot and another person", [BOT, MEMBER3]],
    ["our bot and another bot", [BOT, OTHER_BOT]],
    ["only another person", [MEMBER3]],
    ["only another bot", [OTHER_BOT]],
    ["our bot and several others", [BOT, MEMBER3, OTHER_BOT, APPROVER]],
    ["several others, not our bot", [MEMBER3, APPROVER]],
  ])("%s: ignored", (_, ids) => {
    const w = world();
    const c = counted(w);
    const text = `${ids.map(at).join(" ")} login is broken on the web, what can you do?`;
    const job = send(w, text, { blocks: richText(...ids.map(userEl), textEl(" login is broken on the web, what can you do?")) });
    expectIgnored(w, c, job);
  });

  it("another user mentioned only in the structured blocks (the text has no token): ignored", () => {
    const w = world();
    const c = counted(w);
    const job = send(w, `${at(BOT)} login is broken on the web`, { blocks: richText(userEl(BOT), textEl(" login is broken on the web "), userEl(MEMBER3)) });
    expectIgnored(w, c, job);
  });

  it("another user mentioned only as a text token (no blocks, e.g. an API-posted message): ignored", () => {
    const w = world();
    const c = counted(w);
    expectIgnored(w, c, send(w, `${at(BOT)} ${at(MEMBER3)} login is broken on the web`));
  });

  it.each([
    ["@channel", "<!channel>"],
    ["@here", "<!here>"],
    ["@everyone", "<!everyone>"],
    ["a user group", "<!subteam^S0ABC123|@oncall>"],
  ])("our bot together with %s is ignored: a broadcast is not a message for us alone", (_n, token) => {
    const w = world();
    const c = counted(w);
    expectIgnored(w, c, send(w, `${token} ${at(BOT)} what can you do?`));
  });

  it("a broadcast in the structured blocks only (no token in the text) is ignored too", () => {
    const w = world();
    const c = counted(w);
    const job = send(w, `${at(BOT)} what can you do?`, { blocks: richText({ type: "broadcast", range: "here" }, userEl(BOT), textEl(" what can you do?")) });
    expectIgnored(w, c, job);
  });

  it("a broadcast WITHOUT our bot is not a reason to drop an issue report: normal triage", async () => {
    const w = world();
    const c = counted(w);
    await send(w, "<!here> login is broken on the web")!();
    expect(c.triage.n).toBe(1);
    expect(c.assistant.questions).toHaveLength(0);
  });

  it("no mention at all: normal triage and proposal, unchanged", async () => {
    const w = world();
    const c = counted(w);
    await send(w, "login is broken on the web", { blocks: richText(textEl("login is broken on the web")) })!();
    expect(c.triage.n).toBe(1);
    expect(c.assistant.questions).toHaveLength(0);
    expect(w.store.getByMessage(CHANNEL, TS)?.state).toBe("proposed");
  });

  it("an ignored message is never picked up later by the sweeper", async () => {
    const w = world();
    const c = counted(w);
    send(w, `${at(BOT)} ${at(MEMBER3)} login is broken on the web`);
    w.clock.t += 30 * MIN;
    await sweepOnce(w.deps, noJitter);
    expectIgnored(w, c, undefined);
  });
});

describe("threads, approvals and catch-up", () => {
  it("a mention of our bot and someone else under the bot's proposal gets no answer; the proposal is untouched", async () => {
    const w = world();
    await send(w, "login is broken on the web")!();
    const before = w.store.getByMessage(CHANNEL, TS)!;
    const c = counted(w);
    const job = send(w, `${at(BOT)} ${at(MEMBER3)} who can approve this?`, { ts: REPLY_TS, user: MEMBER3, thread_ts: TS });
    expect(job).toBeUndefined();
    expect(c.assistant.questions).toHaveLength(0);
    expect(w.slack.posts).toHaveLength(1); // only the proposal
    expect(w.store.getByMessage(CHANNEL, TS)).toMatchObject({ state: "proposed", proposal_ts: before.proposal_ts });
  });

  it("the author's clarification reply that mentions someone else is not taken as the answer", async () => {
    const w = world();
    w.deps.triage = async () => output({ decision: "needs_info", kind: null, project: null, title: "", summary: "", missing: [] });
    await send(w, "The login button does nothing.")!();
    expect(w.store.getByMessage(CHANNEL, TS)?.state).toBe("needs_info");
    const c = counted(w);
    const job = send(w, `${at(MEMBER3)} can you confirm it's the web app?`, { ts: REPLY_TS, thread_ts: TS });
    expect(job).toBeUndefined();
    expect(c.triage.n).toBe(0);
    expect(w.store.getByMessage(CHANNEL, TS)).toMatchObject({ state: "needs_info", followup_count: 0 });
  });

  it("a ✅ on a proposal still approves and files exactly one issue, even after an ignored mention in its thread", async () => {
    const w = world();
    await send(w, "login is broken on the web")!();
    send(w, `${at(MEMBER3)} can you take a look?`, { ts: REPLY_TS, user: APPROVER, thread_ts: TS });
    const proposalTs = w.store.getByMessage(CHANNEL, TS)!.proposal_ts!;
    await (await persistChecked(w.deps, reactionBody({ ts: proposalTs })))!();
    expect(w.github.calls).toHaveLength(1);
    expect(w.store.getByMessage(CHANNEL, TS)?.state).toBe("replied"); // issue created and its link posted
  });

  it("startup catch-up applies the same rule, using the history's structured blocks", async () => {
    const w = world();
    await approved(w, TS); // a stored message: the starting point
    const c = counted(w);
    w.slack.channelHistory.push(
      { channel: CHANNEL, ts: "1700000005.000100", user: MEMBER3, text: "checkout is broken on the web", blocks: richText(textEl("checkout is broken on the web "), userEl(APPROVER)) },
      { channel: CHANNEL, ts: "1700000009.000100", user: MEMBER3, text: "search is broken on the web" },
    );
    expect((await catchUp(w.deps, { max: 100 })).fed).toBe(1);
    expect(w.store.getByMessage(CHANNEL, "1700000005.000100")).toBeUndefined();
    expect(w.store.getByMessage(CHANNEL, "1700000009.000100")?.state).toBe("proposed");
    expect(c.triage.n).toBe(1);
  });
});
