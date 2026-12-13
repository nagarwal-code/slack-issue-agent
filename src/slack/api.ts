import type { App } from "@slack/bolt";

// The only Slack call the handlers make. A seam, so tests use an in-memory fake and never a network.
export type SlackApi = {
  postMessage(a: { channel: string; thread_ts: string; text: string }): Promise<{ ts: string }>;
  // Messages in a thread, oldest first, so recovery can tell whether our own post already landed.
  threadMessages(a: { channel: string; thread_ts: string }): Promise<{ ts: string; user?: string; text?: string }[]>;
};

export const slackApiFrom = (client: App["client"]): SlackApi => ({
  async postMessage({ channel, thread_ts, text }) {
    // link_names off: no @name expansion. Callers also escape anything user-derived (escapeSlack).
    const res = await client.chat.postMessage({ channel, thread_ts, text, link_names: false, unfurl_links: false, unfurl_media: false });
    if (!res.ok || !res.ts) throw new Error("chat.postMessage returned no ts");
    return { ts: res.ts };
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
