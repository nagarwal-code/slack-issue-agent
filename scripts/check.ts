// Read-only connectivity checks, one service per run: npm run check:groq | check:slack | check:github
// Never creates an issue, never posts a message, never prints a token. Run by hand only, not by tests or CI.
import { fileURLToPath } from "node:url";
import { loadRegistry } from "../src/registry.js";
import { loadSettings } from "../src/slack/settings.js";
import { MODEL } from "../src/triage/triage.js";

const need = (name: string) => {
  const v = process.env[name]?.trim();
  if (!v) { console.error(`${name} is not set: refusing to run.`); process.exit(2); }
  return v;
};
let failed = false;
const report = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) failed = true;
};
// redirect: "error" so a bearer token can never follow a 3xx to another host.
const call = (url: string, init: RequestInit) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000), ...init });
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

type SlackReply = { ok: boolean; error?: string; [k: string]: unknown };
const slack = async (method: string, token: string, params: Record<string, string> = {}) =>
  (await call(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  }).then((r) => r.json())) as SlackReply;

const checks = {
  async groq() {
    const r = await call("https://api.groq.com/openai/v1/models", { headers: { authorization: `Bearer ${need("GROQ_API_KEY")}` } });
    report("groq key accepted (GET /models, no tokens spent)", r.ok, `HTTP ${r.status}`);
    if (r.ok) {
      const ids = ((await r.json()) as { data?: { id: string }[] }).data?.map((m) => m.id) ?? [];
      report(`model ${MODEL} is available`, ids.includes(MODEL));
    }
  },

  async slack() {
    const bot = need("SLACK_BOT_TOKEN");
    const app = need("SLACK_APP_TOKEN");
    const settings = loadSettings(here("../config.json"));
    const who = await slack("auth.test", bot);
    report("bot token auth.test", who.ok, who.ok ? `bot user "${who.user}" (${who.user_id}), bot_id ${who.bot_id}, team ${who.team}` : who.error);
    const appId = app.split("-")[2] ?? "?"; // an app id is not a secret
    if (who.ok) {
      // Identity is ids and workspace, not names: auth.test's username can differ from the manifest display name.
      console.log(`INFO workspace ${who.team} (${who.team_id}); bot username "${who.user}", user_id ${who.user_id}, bot_id ${who.bot_id}; app ${appId}`);
      // Optional pins in .env. Slack cannot tie the two tokens to one app with the scopes granted, so pin the app id too.
      for (const [name, got] of [["SLACK_EXPECT_TEAM_ID", who.team_id], ["SLACK_EXPECT_BOT_USER_ID", who.user_id], ["SLACK_EXPECT_APP_ID", appId]] as const) {
        const want = process.env[name]?.trim();
        if (want) report(`${name} matches`, want === got);
        else console.log(`INFO ${name} not set: printed above, not asserted`);
      }
      // The approval gate tells a person from an app with users.info (needs users:read). Looking up our own bot must work AND say "bot",
      // or every ✅ would be dropped (no scope) or any bot could approve (wrong classification). Read-only; nothing is printed but the verdict.
      const me = await slack("users.info", bot, { user: who.user_id as string });
      report("users.info works for the human check (needs users:read) and calls our bot a bot", me.ok && (me.user as { is_bot?: boolean } | undefined)?.is_bot === true, me.ok ? "" : `${me.error}${me.needed ? `, needed ${me.needed}` : ""}`);
    }
    const open = await slack("apps.connections.open", app); // returns a one-time wss URL, which is discarded unused
    report("app token can open Socket Mode (needs connections:write)", open.ok, open.ok ? "URL issued, not used" : open.error);
    for (const ch of settings.channels) {
      // History needs membership: this fails with not_in_channel if the invited bot is not the one this token belongs to. Messages are not printed.
      const h = await slack("conversations.history", bot, { channel: ch, limit: "1" });
      // On missing_scope Slack names the scope it needed: channels:history means a public channel, groups:history a private one.
      report(`bot is in ${ch} and can read history`, h.ok, h.ok ? "" : `${h.error}${h.needed ? `, needed ${h.needed}` : ""}${h.provided ? `, token has ${h.provided}` : ""}`);
      // The same check startup makes: the agent refuses to run unless Slack says the channel is private (needs groups:read).
      const info = await slack("conversations.info", bot, { channel: ch });
      const priv = (info.channel as { is_private?: boolean } | undefined)?.is_private;
      report(`${ch} is a private channel (startup refuses a public one; needs groups:read)`, info.ok && priv === true, info.ok ? (priv === true ? "" : "Slack says it is public") : `${info.error}${info.needed ? `, needed ${info.needed}` : ""}`);
    }
  },

  async github() {
    const token = need("GITHUB_TOKEN");
    const gh = (path: string) => call(`https://api.github.com${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "connectivity-check" },
    });
    const me = await gh("/user");
    report("token accepted (GET /user)", me.ok, me.ok ? `login ${((await me.json()) as { login: string }).login}` : `HTTP ${me.status}`);
    for (const [key, p] of Object.entries(loadRegistry(here("../registry.json")))) {
      const repo = `/repos/${p.owner}/${p.repo}`;
      const r = await gh(repo);
      const d = (r.ok ? await r.json() : {}) as { has_issues?: boolean; archived?: boolean; permissions?: unknown };
      report(`${key}: ${p.owner}/${p.repo} readable, issues enabled, not archived`, r.ok && d.has_issues === true && d.archived === false,
        r.ok ? `permissions ${JSON.stringify(d.permissions ?? "not reported")}` : `HTTP ${r.status}`);
      const l = await gh(`${repo}/issues?per_page=1&state=all`); // read only; titles are not printed
      report(`${key}: issues list readable`, l.ok, `HTTP ${l.status}`);
      const a = await gh(`${repo}/assignees/${encodeURIComponent(p.assignee)}`);
      report(`${key}: assignee ${p.assignee} can be assigned`, a.status === 204, `HTTP ${a.status}`);
    }
    console.log("NOT VERIFIED: Issues write permission. It cannot be proven without creating an issue.");
  },
};

const which = process.argv[2] ?? "";
if (!Object.hasOwn(checks, which)) { console.error("usage: check.ts groq|slack|github"); process.exit(2); }
await checks[which as keyof typeof checks]().catch((e) => { console.error("error:", e instanceof Error ? e.message : "unknown"); failed = true; });
process.exit(failed ? 1 : 0);
