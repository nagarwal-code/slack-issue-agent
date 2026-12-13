import type { CreateOutcome } from "../../src/github/index.js";
import type { SlackApi } from "../../src/slack/api.js";

export function fakeSlack(opts: { failOn?: (text: string) => boolean } = {}) {
  const posts: { channel: string; thread_ts: string; text: string; ts: string }[] = [];
  const api: SlackApi = {
    async postMessage(a) {
      if (opts.failOn?.(a.text)) throw new Error("slack down");
      const ts = `1800000000.${String(posts.length + 1).padStart(6, "0")}`;
      posts.push({ ...a, ts });
      return { ts };
    },
  };
  return Object.assign(api, { posts });
}

export type CreateArgs = { owner: string; repo: string; title: string; body: string; labels?: string[]; assignee?: string };

// A scripted GitHub. `calls` is what every issue-creating test asserts on.
export function fakeGitHub(outcome: CreateOutcome | (() => CreateOutcome) = { kind: "created", number: 7, url: "https://github.com/o/r/issues/7" }, delayMs = 0) {
  const calls: CreateArgs[] = [];
  return {
    calls,
    async createIssue(a: CreateArgs): Promise<CreateOutcome> {
      calls.push(a);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return typeof outcome === "function" ? outcome() : outcome;
    },
  };
}

export function fakeLog() {
  const lines: { level: string; o: Record<string, unknown> }[] = [];
  const at = (level: string) => (o: Record<string, unknown>) => void lines.push({ level, o });
  return { info: at("info"), warn: at("warn"), error: at("error"), lines, reasons: () => lines.map((l) => l.o.reason) };
}

export const AUTHOR = "U0000AUT1";
export const APPROVER = "U0000AP01";
export const APPROVER2 = "U0000AP02";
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

export const output = (o: Record<string, unknown> = {}) => ({ decision: "actionable", kind: "bug", project: "web", title: "Web login fails", summary: "Users cannot log in on web.", ...o });
