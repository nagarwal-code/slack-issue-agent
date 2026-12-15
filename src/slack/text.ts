// Slack mrkdwn treats & < > as syntax: <!channel>, <@U1> and <url|label> are all live. Escaping them is the whole defence.
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim(); // no newline can start a fake line
export const escapeSlack = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const MAX_ESCAPED = 3500; // Slack recommends under ~4000 characters of text per message

type Proposal = { channel: string; ts: string; owner: string; repo: string; kind: string; title: string; summary: string; original: string };

// What recovery searches for to tell a landed proposal from a missing one. Built from Slack ids only.
export const refFor = (channel: string, ts: string): string => `slack-ref:${channel}:${ts}`;

// What recovery searches for to tell a landed clarification from a missing one. Deliberately NOT built on refFor's prefix:
// postProposal looks for refFor(...) in this thread, and must never mistake the question for the proposal.
export const clarifyRefFor = (channel: string, ts: string): string => `clarify-ref:${channel}:${ts}`;

// A fixed question: no Slack text goes into it. `keys` are registry keys (our config), so they are safe to show.
export function clarifyText(p: { channel: string; ts: string; keys: readonly string[] }): string {
  return [
    "Thanks for the report! I need a bit more detail before I can draft an issue for it.",
    `Could you reply in this thread with where it happens (${p.keys.map(escapeSlack).join(", ")}) and what you see? I'll use your first reply, and I'll only ask once.`,
    `Ref: \`${clarifyRefFor(p.channel, p.ts)}\``,
  ].join("\n");
}

// The draft reads like a chat reply. The AI's words are labelled as generated, and the original stays visible, fenced, below them.
export function proposalText(p: Proposal): string {
  // Escape one code point at a time and stop at the budget: never splits an emoji or an entity such as &amp;.
  let escaped = "";
  let cut = false;
  for (const ch of p.original) {
    const piece = escapeSlack(ch);
    if (escaped.length + piece.length > MAX_ESCAPED) {
      cut = true;
      break;
    }
    escaped += piece;
  }
  // A zero-width space between backticks breaks every run of three or more, so the text cannot close our fence.
  const fenced = (cut ? `${escaped}…` : escaped).replace(/`{3,}/g, (run) => [...run].join("\u200b"));
  return [
    "Thanks for flagging this! I've drafted a GitHub issue for it:",
    "",
    `*Title:* ${escapeSlack(oneLine(p.title))}`,
    `*Repo:* \`${p.owner}/${p.repo}\` (${escapeSlack(p.kind)})`,
    `*Summary:* ${escapeSlack(oneLine(p.summary))} _(AI-generated, may be wrong)_`,
    "",
    "*Your original message:*",
    "```",
    fenced,
    "```",
    "If that looks right, react with :white_check_mark: and I'll file it. Anyone in this channel can approve.",
    `Ref: \`${refFor(p.channel, p.ts)}\``,
  ].join("\n");
}
