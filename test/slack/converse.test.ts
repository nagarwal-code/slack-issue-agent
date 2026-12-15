import { describe, expect, it, vi } from "vitest";
import { catchUp } from "../../src/recovery/catchup.js";
import { loadRegistry } from "../../src/registry.js";
import { persist, persistChecked, type Deps } from "../../src/slack/handlers.js";
import { openStore } from "../../src/store/store.js";
import { tempDbPath } from "../store/helpers.js";
import { world } from "../recovery/helpers.js";
import { APPROVER, AUTHOR, BOT, CHANNEL, OTHER_BOT, fakeGitHub, fakeLog, fakeSlack, msgBody, output, reactionBody } from "./fakes.js";

const registry = loadRegistry("registry.json");
const chatter = output({ decision: "ignore", kind: null, project: null, title: "", summary: "" });
const needsInfo = output({ decision: "needs_info", kind: null, project: null, title: "", summary: "" });
const ANSWER = "Here is how it works:\n• one\n• two";
const TS = "1700000000.000100";
const mention = (rest: string) => `<@${BOT}> ${rest}`;

function setup(o: { triage?: Deps["triage"]; converse?: Deps["converse"] | null } = {}) {
  const store = openStore(tempDbPath());
  const github = fakeGitHub();
  const slack = fakeSlack();
  const log = fakeLog();
  const converse = vi.fn(async (_i: { message: string; thread: { from: string; text: string }[] }) => ANSWER);
  const deps: Deps = {
    store, slack, github, registry, settings: { channels: [CHANNEL] }, botUserId: BOT, log, now: () => 1_000,
    triage: o.triage ?? (async () => chatter),
    ...(o.converse === null ? {} : { converse: o.converse ?? (converse as unknown as Deps["converse"]) }),
  };
  const run = async (body: unknown) => {
    const job = await persistChecked(deps, body);
    await job?.();
    return job;
  };
  return { deps, store, github, slack, log, converse, run };
}

describe("a message that mentions only the bot gets a reply in its thread", () => {
  it("answers once, in the thread of the message, and files nothing", async () => {
    const s = setup();
    await s.run(msgBody({ ts: TS, text: mention("how does approval work?") }));
    expect(s.converse).toHaveBeenCalledTimes(1);
    expect(s.converse.mock.calls[0]![0]).toEqual({ message: "how does approval work?", thread: [] }); // our own mention is stripped
    expect(s.slack.posts).toHaveLength(1);
    expect(s.slack.posts[0]).toMatchObject({ channel: CHANNEL, thread_ts: TS, text: ANSWER });
    expect(s.store.getByMessage(CHANNEL, TS)?.state).toBe("ignored");
    expect(s.github.calls).toHaveLength(0);
  });

  it("a redelivered event and a second event for the same message do not answer twice", async () => {
    const s = setup();
    const body = msgBody({ ts: TS, text: mention("hello"), eventId: "EvDup" });
    await s.run(body);
    await s.run(body);
    await s.run(msgBody({ ts: TS, text: mention("hello"), eventId: "EvDup2" }));
    expect(s.converse).toHaveBeenCalledTimes(1);
    expect(s.slack.posts).toHaveLength(1);
  });

  it("a model failure posts one short apology and is not retried", async () => {
    const converse = vi.fn(async () => { throw new Error("429"); });
    const s = setup({ converse: converse as never });
    await s.run(msgBody({ ts: TS, text: mention("hello") }));
    expect(converse).toHaveBeenCalledTimes(1);
    expect(s.slack.posts).toHaveLength(1);
    expect(s.slack.posts[0]!.text).toMatch(/try again/i);
    expect(s.slack.posts[0]!.text).not.toContain("429");
  });

  it("a Slack failure while replying does not throw out of the job", async () => {
    const s = setup();
    s.slack.postMessage = async () => { throw new Error("slack down"); };
    await expect(s.run(msgBody({ ts: TS, text: mention("hello") }))).resolves.toBeDefined();
    expect(s.log.reasons()).toContain("converse_post_failed");
  });

  it("with no converser configured the bot stays silent", async () => {
    const s = setup({ converse: null });
    await s.run(msgBody({ ts: TS, text: mention("hello") }));
    expect(s.slack.posts).toHaveLength(0);
  });
});

describe("everything else stays silent", () => {
  it("ordinary conversation with no mention gets no reply", async () => {
    const s = setup();
    await s.run(msgBody({ text: "anyone up for lunch? bob said the new place is good" }));
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.slack.posts).toHaveLength(0);
  });

  it.each([
    ["another person", `<@${AUTHOR}> ${mention("can you two sync on this?")}`],
    ["another bot", `<@${OTHER_BOT}> ${mention("hello")}`],
    ["@channel", `<!channel> ${mention("is the build green?")}`],
    ["someone else only", `<@${AUTHOR}> are you free for a call?`],
  ])("mentioning %s as well gets no reply", async (_who, text) => {
    const s = setup();
    await s.run(msgBody({ text }));
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.slack.posts).toHaveLength(0);
  });

  it("never answers its own messages, even ones that mention it, or any other bot's", async () => {
    const s = setup();
    await s.run(msgBody({ user: BOT, text: mention("hello") }));
    await s.run(msgBody({ ts: "1700000001.000100", user: OTHER_BOT, text: mention("hello"), extra: { bot_id: "B2" } }));
    await s.run(msgBody({ ts: "1700000002.000100", text: mention("hello"), extra: { bot_id: "B1", subtype: "bot_message" } }));
    expect(s.store.countItems()).toBe(0);
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.slack.posts).toHaveLength(0);
  });

  it("a mention outside the channel allowlist is dropped before anything runs", async () => {
    const s = setup();
    await s.run(msgBody({ channel: "C0000009Z", text: mention("hello") }));
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.store.countItems()).toBe(0);
  });
});

describe("issue detection is separate from conversation", () => {
  it("an unmentioned bug report still gets a proposal, with repo and assignee from the registry, and files only after ✅", async () => {
    const s = setup({ triage: async () => output() });
    await s.run(msgBody({ ts: TS, text: "login is broken on the web" }));
    const item = s.store.getByMessage(CHANNEL, TS)!;
    expect(item.state).toBe("proposed");
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.github.calls).toHaveLength(0); // no approval yet
    await s.run(reactionBody({ ts: item.proposal_ts!, user: APPROVER }));
    await s.run(reactionBody({ ts: item.proposal_ts!, user: APPROVER })); // a second ✅ must not file again
    expect(s.github.calls).toHaveLength(1);
    expect(s.github.calls[0]).toMatchObject({ owner: "saksham-ancilar", repo: "shopsy-web", assignee: "nagarwal-code" });
  });

  it("a report that also mentions the bot goes through the proposal workflow, not chat", async () => {
    const s = setup({ triage: async () => output() });
    await s.run(msgBody({ ts: TS, text: mention("login is broken on the web") }));
    expect(s.store.getByMessage(CHANNEL, TS)?.state).toBe("proposed");
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.slack.posts).toHaveLength(1);
    expect(s.slack.posts[0]!.text).toContain("drafted a GitHub issue");
    expect(s.github.calls).toHaveLength(0);
  });

  it("a vague mention that triage parks as needs_info gets the clarification question, not a chat answer", async () => {
    const s = setup({ triage: async () => needsInfo });
    await s.run(msgBody({ ts: TS, text: mention("something is broken") }));
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.slack.posts).toHaveLength(1);
    expect(s.slack.posts[0]!.text).toContain("more detail");
  });
});

describe("follow-ups in a thread keep their context", () => {
  async function thread(s: ReturnType<typeof setup>) {
    await s.run(msgBody({ ts: TS, text: mention("what is a proposal?") }));
    s.slack.threadHistory.push({ channel: CHANNEL, thread_ts: TS, ts: TS, user: AUTHOR, text: "what is a proposal?" });
    s.converse.mockClear();
  }

  it("a second mention in the thread is answered in that thread with the earlier messages as context", async () => {
    const s = setup();
    await thread(s);
    await s.run(msgBody({ ts: "1900000000.000100", text: mention("and who can approve it?"), extra: { thread_ts: TS } }));
    expect(s.converse).toHaveBeenCalledTimes(1);
    expect(s.converse.mock.calls[0]![0]).toEqual({
      message: "and who can approve it?",
      thread: [{ from: "member", text: "what is a proposal?" }, { from: "assistant", text: ANSWER }],
    });
    expect(s.slack.posts.at(-1)).toMatchObject({ thread_ts: TS, text: ANSWER });
    expect(s.store.countItems()).toBe(1); // a thread reply never becomes an item
  });

  it("a reply in the thread without a mention, or with another person mentioned, gets nothing", async () => {
    const s = setup();
    await thread(s);
    const before = s.slack.posts.length;
    await s.run(msgBody({ ts: "1700000100.000100", text: "thanks, that helps", extra: { thread_ts: TS } }));
    await s.run(msgBody({ ts: "1700000200.000100", text: `<@${AUTHOR}> ${mention("what do you think?")}`, extra: { thread_ts: TS } }));
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.slack.posts).toHaveLength(before);
  });

  it("a redelivered thread reply is answered once", async () => {
    const s = setup();
    await thread(s);
    const body = msgBody({ ts: "1900000000.000100", text: mention("and who can approve it?"), extra: { thread_ts: TS }, eventId: "EvThread" });
    await s.run(body);
    await s.run(body);
    expect(s.converse).toHaveBeenCalledTimes(1);
  });

  it("if the thread cannot be read, it apologises instead of answering without context", async () => {
    const s = setup();
    await thread(s);
    s.slack.threadMessages = async () => { throw new Error("slack down"); };
    await s.run(msgBody({ ts: "1900000000.000100", text: mention("and who can approve it?"), extra: { thread_ts: TS } }));
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.slack.posts.at(-1)!.text).toMatch(/try again/i);
  });
});

describe("startup catch-up applies the same rules", () => {
  const hist = (w: ReturnType<typeof world>, ts: string, o: Record<string, unknown>) => w.slack.channelHistory.push({ channel: CHANNEL, ts, ...o });

  it("answers a missed mention once, and skips other-person mentions, plain chat and the bot's own messages", async () => {
    const w = world();
    const converse = vi.fn(async () => ANSWER);
    w.deps.converse = converse;
    w.deps.triage = async () => chatter;
    persist(w.deps, msgBody({ ts: "1700000000.000100", text: "earlier" }))!(); // a stored message: the starting point
    hist(w, "1700000001.000100", { user: AUTHOR, text: mention("are you there?") });
    hist(w, "1700000002.000100", { user: AUTHOR, text: `<@${OTHER_BOT}> ${mention("hello")}` });
    hist(w, "1700000003.000100", { user: AUTHOR, text: "just talking" });
    hist(w, "1700000004.000100", { user: BOT, text: mention("hello") });
    hist(w, "1700000005.000100", { user: OTHER_BOT, bot_id: "B2", text: mention("hello") });
    await catchUp(w.deps, { max: 100 });
    await catchUp(w.deps, { max: 100 }); // a second run must add nothing
    expect(converse).toHaveBeenCalledTimes(1);
    expect(w.slack.posts).toHaveLength(1);
    expect(w.slack.posts[0]).toMatchObject({ thread_ts: "1700000001.000100", text: ANSWER });
  });
});
