import type { createGitHub } from "../github/index.js";
import type { Registry } from "../registry.js";
import type { SlackApi } from "./api.js";
import { escapeSlack } from "./text.js";

// The ASK path: a question addressed to the bot (@mention) gets a fixed answer, or issue counts read from GitHub.
// Deterministic on purpose: no model call, and no Slack text ever reaches the reply, so an injected instruction has nothing
// to speak through and no statistic can be invented. Read-only by construction: it only gets `issueCounts`.

export type Topic = "capabilities" | "how_it_works" | "how_to_report" | "approval" | "issue_counts";
export type AskDeps = {
  slack: Pick<SlackApi, "postMessage">;
  github: Pick<ReturnType<typeof createGitHub>, "issueCounts">;
  registry: Registry;
  issueLimit: number;
  log: { info(o: Record<string, unknown>): void; error(o: Record<string, unknown>): void };
};

const mentionOf = (botId: string) => new RegExp(`<@${botId}(\\|[^>]*)?>`);
export const mentionsBot = (text: string, botId: string): boolean => mentionOf(botId).test(text);
const stripMentions = (text: string): string => text.replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, " ").replace(/\s+/g, " ").trim();

const QUESTION = /\?\s*$|^(what|how|which|who|when|where|why|can|could|do|does|is|are|show|list|tell|give|help)\b/i;

// The topic of a mention that reads as a question, or undefined (a report, or a question we cannot answer: triage decides).
export function askTopic(text: string, botId: string): Topic | undefined {
  if (!mentionsBot(text, botId)) return undefined;
  const t = stripMentions(text).toLowerCase();
  if (!QUESTION.test(t)) return undefined; // "@bot checkout is broken on web" is a report
  if (/\bissues?\b/.test(t) && /\b(how many|counts?|number|total|open|closed|exist|most|stats?|statistics)\b/.test(t)) return "issue_counts";
  if (/\bapprov|✅|:white_check_mark:/.test(t)) return "approval";
  if (/\b(report|file|submit|raise|log|create|open)\b/.test(t) && /\b(bugs?|issues?|features?|tasks?|requests?|problems?)\b/.test(t)) return "how_to_report";
  if (/\bhow\b.*\bworks?\b|\bworkflow\b|\bprocess\b/.test(t)) return "how_it_works";
  if (/\b(what can you|what do you do|help|capabilit\w*|who are you|what are you)\b/.test(t)) return "capabilities";
  return undefined;
}

const repoList = (r: Registry) => {
  const names = Object.values(r).map((p) => escapeSlack(p.repo));
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
};

export function staticAnswer(topic: Exclude<Topic, "issue_counts">, registry: Registry, issueLimit: number): string {
  const repos = repoList(registry);
  switch (topic) {
    case "capabilities":
      return [
        "Here's what I can do:",
        "• Spot bug reports, feature requests and tasks posted in this channel, and draft a GitHub issue for each",
        "• Ask for any missing details when a report is unclear",
        "• Create the issue once someone approves my proposal with :white_check_mark:",
        `• Answer questions about issue counts in ${repos} (open, closed and total)`,
        "Mention me with a question, or just post a problem in the channel to report it.",
      ].join("\n");
    case "how_it_works":
      return [
        "Here's how it works:",
        "1. Post a bug, feature request or task in this channel.",
        "2. I reply in the thread with an issue proposal, or ask for details if something's missing.",
        "3. Anyone in the channel reacts with :white_check_mark: on the proposal to approve it.",
        "4. I create the GitHub issue and reply with the link.",
        "Nothing is created on GitHub without that approval.",
      ].join("\n");
    case "how_to_report":
      return [
        "To report something, post a message in this channel describing it. It helps to include:",
        `• Which project it affects (${repos})`,
        "• What's happening, or what you'd like changed",
        "• For bugs: steps to reproduce it and what you expected instead",
        "I'll reply with an issue proposal, and a :white_check_mark: reaction on it creates the issue.",
      ].join("\n");
    case "approval":
      return [
        "Approval works like this:",
        "• I post an issue proposal in the message's thread.",
        "• Any channel member can react with :white_check_mark: to approve it. Reactions from bots don't count.",
        "• The issue is created once, however many people approve.",
        `• Each person can approve up to ${issueLimit} issues per hour.`,
      ].join("\n");
  }
}

export function countsAnswer(counts: { repo: string; open: number; closed: number }[]): string {
  const total = (c: { open: number; closed: number }) => c.open + c.closed;
  const all = counts.reduce((a, c) => ({ open: a.open + c.open, closed: a.closed + c.closed }), { open: 0, closed: 0 });
  const top = Math.max(...counts.map(total));
  const most = counts.filter((c) => total(c) === top).map((c) => escapeSlack(c.repo));
  return [
    "*GitHub issues* (pull requests not included)",
    ...counts.map((c) => `• ${escapeSlack(c.repo)}: ${c.open} open · ${c.closed} closed · ${total(c)} total`),
    `*All projects:* ${all.open} open · ${all.closed} closed · ${total(all)} total`,
    top === 0 ? "No project has any issues yet." : `Most issues: ${most.join(", ")} (${top})`,
  ].join("\n");
}

export const GITHUB_UNAVAILABLE = "I couldn't reach GitHub just now, so I don't have issue numbers. Please try again in a few minutes.";
export const NOT_UNDERSTOOD = "I didn't find an issue to track in that message, and I'm not sure how to answer it.";

// Posts the answer in the thread. Callers make it at most once (a CAS or the event's dedupe) BEFORE calling this.
export async function answer(d: AskDeps, a: { channel: string; thread_ts: string; topic: Topic | "help" }): Promise<void> {
  let text: string;
  if (a.topic === "issue_counts") {
    try {
      text = countsAnswer(await d.github.issueCounts(Object.values(d.registry).map((p) => ({ owner: p.owner, repo: p.repo }))));
    } catch (e) {
      d.log.error({ reason: "issue_counts_failed", err: String(e) });
      text = GITHUB_UNAVAILABLE;
    }
  } else if (a.topic === "help") {
    text = `${NOT_UNDERSTOOD}\n\n${staticAnswer("capabilities", d.registry, d.issueLimit)}`;
  } else text = staticAnswer(a.topic, d.registry, d.issueLimit);
  try {
    await d.slack.postMessage({ channel: a.channel, thread_ts: a.thread_ts, text });
    d.log.info({ reason: "question_answered", topic: a.topic });
  } catch (e) {
    d.log.error({ reason: "answer_post_failed", topic: a.topic, err: String(e) }); // at most once: the asker can ask again
  }
}
