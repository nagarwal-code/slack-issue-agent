import type { CreateOutcome, FindOutcome } from "../../src/github/index.js";
import type { SlackApi } from "../../src/slack/api.js";

export function fakeSlack(opts: { failOn?: (text: string) => boolean; failReactions?: boolean; failError?: Error; bots?: string[]; lookupError?: Error; publicChannels?: string[]; channelError?: Error } = {}) {
  const posts: { channel: string; thread_ts: string; text: string; ts: string; ref?: string }[] = [];
  const reactions = new Map<string, { name: string; users: string[] }[]>(); // key: channel|ts
  const channelHistory: { channel: string; ts: string; user?: string; text?: string; thread_ts?: string; subtype?: string; bot_id?: string; blocks?: unknown }[] = [];
  const api: SlackApi = {
    async isPrivateChannel(channel) {
      if (opts.channelError) throw opts.channelError;
      return !(opts.publicChannels ?? []).includes(channel);
    },
    async isHuman(userId) {
      if (opts.lookupError) throw opts.lookupError;
      return !(opts.bots ?? []).includes(userId);
    },
    async reactionsOn({ channel, ts }) {
      if (opts.failReactions) throw new Error("slack down");
      return reactions.get(`${channel}|${ts}`) ?? [];
    },
    async history({ channel, oldest }) {
      return channelHistory.filter((m) => m.channel === channel && Number(m.ts) > Number(oldest)).sort((a, b) => Number(a.ts) - Number(b.ts));
    },
    async threadMessages({ channel, thread_ts }) {
      return posts.filter((p) => p.channel === channel && p.thread_ts === thread_ts).map((p) => ({ ts: p.ts, user: BOT, text: p.text, ...(p.ref ? { ref: p.ref } : {}) }));
    },
    async postMessage(a) {
      if (opts.failOn?.(a.text)) throw opts.failError ?? new Error("slack down");
      const ts = `1800000000.${String(posts.length + 1).padStart(6, "0")}`;
      posts.push({ ...a, ts });
      return { ts };
    },
  };
  return Object.assign(api, { posts, reactions, channelHistory });
}

export type CreateArgs = { owner: string; repo: string; title: string; body: string; labels?: string[]; assignee?: string };

// A scripted GitHub. `calls` is what every issue-creating test asserts on.
export function fakeGitHub(outcome: CreateOutcome | (() => CreateOutcome) = { kind: "created", number: 7, url: "https://github.com/o/r/issues/7" }, delayMs = 0) {
  const calls: CreateArgs[] = [];
  const finds: { owner: string; repo: string; since: string; creator?: string }[] = [];
  // Listing results are scripted per call; the last one repeats. Default: a clean, empty listing.
  const listings: (FindOutcome | Error)[] = [];
  const github = {
    calls,
    finds,
    listings,
    findDelays: [] as number[], // per-call delay in ms, consumed in order: lets a test make one reconciler slower
    login: async () => github.loginName,
    loginName: "bot-login",
    async findByMarker(a: { owner: string; repo: string; since: string; creator?: string }): Promise<FindOutcome> {
      finds.push(a);
      const wait = github.findDelays.shift();
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const next = listings.length > 1 ? listings.shift()! : (listings[0] ?? { complete: true as const, matches: [] });
      if (next instanceof Error) throw next;
      return next;
    },
    // Read-only counts for questions: scripted per test; `countCalls` lets tests assert the ASK path's GitHub use.
    counts: [] as { owner: string; repo: string; open: number; closed: number }[] | Error,
    countCalls: 0,
    async issueCounts(repos: readonly { owner: string; repo: string }[]) {
      github.countCalls++;
      if (github.counts instanceof Error) throw github.counts;
      return repos.map((r) => (github.counts as { owner: string; repo: string; open: number; closed: number }[]).find((c) => c.repo === r.repo) ?? { ...r, open: 0, closed: 0 });
    },
    async createIssue(a: CreateArgs): Promise<CreateOutcome> {
      calls.push(a);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return typeof outcome === "function" ? outcome() : outcome;
    },
  };
  return github;
}

export function fakeLog() {
  const lines: { level: string; o: Record<string, unknown> }[] = [];
  const at = (level: string) => (o: Record<string, unknown>) => void lines.push({ level, o });
  return { info: at("info"), warn: at("warn"), error: at("error"), lines, reasons: () => lines.map((l) => l.o.reason) };
}

export const AUTHOR = "U0000AUT1";
// Any channel member can submit and approve. These are just two different members who are not the author.
export const APPROVER = "U0000AP01";
export const APPROVER2 = "U0000AP02";
export const MEMBER3 = "U0000MEM3";
export const OTHER_BOT = "U0000BOT2";
export const BOT = "U0000BOT1";
export const CHANNEL = "C0000001A";

let n = 0;
export const msgBody = (o: { channel?: string; ts?: string; user?: string; text?: string; eventId?: string; extra?: Record<string, unknown> } = {}) => ({
  event_id: o.eventId ?? `EvM${++n}`,
  team_id: "T1",
  event: { type: "message", channel: o.channel ?? CHANNEL, ts: o.ts ?? "1700000000.000100", user: o.user ?? AUTHOR, text: o.text ?? "login is broken on the web", ...o.extra },
});

export const reactionBody = (o: { user?: string; reaction?: string; channel?: string; ts: string; eventId?: string }) => ({
  event_id: o.eventId ?? `EvR${++n}`,
  team_id: "T1",
  event: { type: "reaction_added", user: o.user ?? APPROVER, reaction: o.reaction ?? "white_check_mark", item: { type: "message", channel: o.channel ?? CHANNEL, ts: o.ts } },
});

// project_evidence "web" is in the default message text, so the default output passes validateFreshTriage.
export const output = (o: Record<string, unknown> = {}) => ({ injected_text: "", project_evidence: "web", decision: "actionable", kind: "bug", project: "web", title: "Web login fails", summary: "Users cannot log in on web.", ...o });

// A scripted @mention assistant. `questions` is what reached the model. The default has no model at all (it always fails as
// unavailable), so tests that don't care about Q&A exercise the fixed fallback answers.
export function fakeAssistant(...replies: (unknown | Error)[]) {
  const questions: string[] = [];
  const fn = async (q: string) => {
    questions.push(q);
    const r = replies.length > 1 ? replies.shift() : replies[0];
    if (r === undefined || r instanceof Error) throw r ?? Object.assign(new Error("unavailable"), { reason: "unavailable" });
    return r;
  };
  return Object.assign(fn, { questions });
}
