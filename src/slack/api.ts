import type { App } from "@slack/bolt";

// The only Slack call the handlers make. A seam, so tests use an in-memory fake and never a network.
export type SlackApi = {
  postMessage(a: { channel: string; thread_ts: string; text: string }): Promise<{ ts: string }>;
  // Messages in a thread, oldest first, so recovery can tell whether our own post already landed.
  threadMessages(a: { channel: string; thread_ts: string }): Promise<{ ts: string; user?: string; text?: string }[]>;
  // Reactions on one message, so an approval made before the proposal's ts was stored can still be applied.
  reactionsOn(a: { channel: string; ts: string }): Promise<{ name: string; users: string[] }[]>;
  // ALL channel messages newer than `oldest` (exclusive), oldest first, for the startup catch-up (a page cap guards runaway reads).
  history(a: { channel: string; oldest: string }): Promise<{ ts: string; user?: string; text?: string; thread_ts?: string; subtype?: string; bot_id?: string }[]>;
};

export const slackApiFrom = (client: App["client"]): SlackApi => ({
  async postMessage({ channel, thread_ts, text }) {
    // link_names off: no @name expansion. Callers also escape anything user-derived (escapeSlack).
    const res = await client.chat.postMessage({ channel, thread_ts, text, link_names: false, unfurl_links: false, unfurl_media: false });
    if (!res.ok || !res.ts) throw new Error("chat.postMessage returned no ts");
    return { ts: res.ts };
  },
  async reactionsOn({ channel, ts }) {
    const res = await client.reactions.get({ channel, timestamp: ts, full: true });
    if (!res.ok) throw new Error("reactions.get failed");
    const m = res.message as { reactions?: { name?: string; users?: string[] }[] } | undefined;
    return (m?.reactions ?? []).map((r) => ({ name: r.name ?? "", users: r.users ?? [] }));
  },
  async history({ channel, oldest }) {
    const out: Awaited<ReturnType<SlackApi["history"]>> = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await client.conversations.history({ channel, oldest, inclusive: false, limit: 200, cursor });
      if (!res.ok) throw new Error("conversations.history failed");
      for (const m of res.messages ?? []) if (m.ts) out.push({ ts: m.ts, user: m.user, text: m.text, thread_ts: m.thread_ts, subtype: m.subtype, bot_id: m.bot_id });
      cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor && ++pages < 50);
    return out.sort((a, b) => Number(a.ts) - Number(b.ts)); // conversations.history is newest first
  },
  async threadMessages({ channel, thread_ts }) {
    const out: { ts: string; user?: string; text?: string }[] = [];
    let cursor: string | undefined;
    do {
      const res = await client.conversations.replies({ channel, ts: thread_ts, limit: 200, cursor });
      if (!res.ok) throw new Error("conversations.replies failed");
      for (const m of res.messages ?? []) if (m.ts) out.push({ ts: m.ts, user: m.user, text: m.text });
      cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out;
  },
});
