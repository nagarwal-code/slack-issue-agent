import { webApi, type App } from "@slack/bolt";

// The only Slack call the handlers make. A seam, so tests use an in-memory fake and never a network.
export type SlackApi = {
  // `ref` travels as hidden message metadata, so recovery can find the post without showing users an internal id.
  postMessage(a: { channel: string; thread_ts: string; text: string; ref?: string }): Promise<{ ts: string }>;
  // Messages in a thread, oldest first, so recovery can tell whether our own post already landed (by its metadata `ref`).
  threadMessages(a: { channel: string; thread_ts: string }): Promise<{ ts: string; user?: string; text?: string; ref?: string }[]>;
  // True for a person: not an app or bot user, not Slackbot, not deactivated. A reaction event carries no bot flag, so this is the check.
  isHuman(userId: string): Promise<boolean>;
  // True only when Slack says the channel is private (conversations.info needs groups:read and bot membership). A failure is thrown.
  isPrivateChannel(channel: string): Promise<boolean>;
  // Reactions on one message, so an approval made before the proposal's ts was stored can still be applied.
  reactionsOn(a: { channel: string; ts: string }): Promise<{ name: string; users: string[] }[]>;
  // ALL channel messages newer than `oldest` (exclusive), oldest first, for the startup catch-up (a page cap guards runaway reads).
  history(a: { channel: string; oldest: string }): Promise<{ ts: string; user?: string; text?: string; thread_ts?: string; subtype?: string; bot_id?: string; blocks?: unknown }[]>;
};

const REF_EVENT = "slack_agent_ref"; // metadata event_type: letters, digits, underscores only

// The human check runs BEFORE the ack, and Slack wants the ack within 3 seconds. The bot's own client has no timeout and retries
// for ~30 minutes, which would hold the ack for as long. The lookup gets its own client: a hard timeout, no retries, and a
// rate-limited call is rejected instead of waited out. A failure is thrown, so the event is not acked and Slack redelivers it.
export const LOOKUP_TIMEOUT_MS = 1500;
export const HUMAN_TTL_MS = 10 * 60_000; // a person stays a person, so only a deactivation can change an answer
export const newLookupClient = (token: string, o: { timeout?: number; slackApiUrl?: string } = {}) =>
  new webApi.WebClient(token, { timeout: o.timeout ?? LOOKUP_TIMEOUT_MS, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, ...(o.slackApiUrl ? { slackApiUrl: o.slackApiUrl } : {}) });

export const slackApiFrom = (client: App["client"], lookup: App["client"] = client, now: () => number = Date.now): SlackApi => {
  const known = new Map<string, { human: boolean; until: number }>(); // answers only: a failure is never cached
  return {

    async postMessage({ channel, thread_ts, text, ref }) {
      // link_names off: no @name expansion. Callers also escape anything user-derived (escapeSlack).
      const metadata = ref ? { metadata: { event_type: REF_EVENT, event_payload: { ref } } } : {};
      const res = await client.chat.postMessage({ channel, thread_ts, text, link_names: false, unfurl_links: false, unfurl_media: false, ...metadata });
      if (!res.ok || !res.ts) throw new Error("chat.postMessage returned no ts");
      return { ts: res.ts };
    },
    async isPrivateChannel(channel) {
      return (await lookup.conversations.info({ channel })).channel?.is_private === true;
    },
    async isHuman(userId) {
      const hit = known.get(userId);
      if (hit && hit.until > now()) return hit.human;
      let human: boolean;
      try {
        const u = (await lookup.users.info({ user: userId })).user;
        human = !!u && u.is_bot !== true && u.is_app_user !== true && u.is_workflow_bot !== true && u.deleted !== true && u.id !== "USLACKBOT";
      } catch (e) {
        if ((e as { data?: { error?: unknown } } | null)?.data?.error !== "user_not_found") throw e;
        human = false;
      }
      known.set(userId, { human, until: now() + HUMAN_TTL_MS });
      return human;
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
        for (const m of res.messages ?? []) if (m.ts) out.push({ ts: m.ts, user: m.user, text: m.text, thread_ts: m.thread_ts, subtype: m.subtype, bot_id: m.bot_id, blocks: m.blocks });
        cursor = res.response_metadata?.next_cursor || undefined;
      } while (cursor && ++pages < 50);
      return out.sort((a, b) => Number(a.ts) - Number(b.ts)); // conversations.history is newest first
    },
    async threadMessages({ channel, thread_ts }) {
      const out: { ts: string; user?: string; text?: string }[] = [];
      let cursor: string | undefined;
      do {
        const res = await client.conversations.replies({ channel, ts: thread_ts, limit: 200, cursor, include_all_metadata: true });
        if (!res.ok) throw new Error("conversations.replies failed");
        for (const m of res.messages ?? []) {
          const ref = m.metadata?.event_type === REF_EVENT ? (m.metadata.event_payload as Record<string, unknown> | undefined)?.ref : undefined;
          if (m.ts) out.push({ ts: m.ts, user: m.user, text: m.text, ...(typeof ref === "string" ? { ref } : {}) });
        }
        cursor = res.response_metadata?.next_cursor || undefined;
      } while (cursor);
      return out;
    },
  };
};
