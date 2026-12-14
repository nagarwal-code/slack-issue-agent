import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LOOKUP_TIMEOUT_MS, newLookupClient, slackApiFrom } from "../../src/slack/api.js";

// A local HTTP server stands in for Slack, so the real @slack/web-api retry, timeout and rate-limit code runs with no network.
let server: Server | undefined;
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});

async function slackAt(handler: (n: number, res: import("node:http").ServerResponse) => void) {
  const hits = { n: 0 };
  server = createServer((req, res) => { req.resume(); handler(++hits.n, res); });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  return { url, hits };
}
const json = (res: import("node:http").ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const api = (url: string, o: { timeout?: number; now?: () => number } = {}) => {
  const lookup = newLookupClient("xoxb-fake", { slackApiUrl: url, timeout: o.timeout ?? 300 });
  return slackApiFrom(lookup as never, lookup, o.now); // main.ts passes the bot client first; isHuman only ever uses the lookup client
};

describe("isHuman: who counts as a person", () => {
  it.each([
    ["a normal member", { id: "U1", is_bot: false }, true],
    ["a bot user", { id: "U1", is_bot: true }, false],
    ["an app user", { id: "U1", is_app_user: true }, false],
    ["a workflow bot", { id: "U1", is_bot: false, is_workflow_bot: true }, false],
    ["a deactivated user", { id: "U1", deleted: true }, false],
    ["Slackbot, which is_bot does not flag", { id: "USLACKBOT", is_bot: false }, false],
  ])("%s", async (_n, user, want) => {
    const { url } = await slackAt((_n2, res) => json(res, { ok: true, user }));
    expect(await api(url).isHuman("U1")).toBe(want);
  });

  it("user_not_found is not a person (fails closed); any other Slack error is thrown so the event is redelivered", async () => {
    const a = await slackAt((_n, res) => json(res, { ok: false, error: "user_not_found" }));
    expect(await api(a.url).isHuman("U9")).toBe(false);
    await new Promise<void>((r) => server!.close(() => r()));
    const b = await slackAt((_n, res) => json(res, { ok: false, error: "missing_scope", needed: "users:read" }));
    await expect(api(b.url).isHuman("U9")).rejects.toMatchObject({ data: { error: "missing_scope" } });
  });
});

describe("the lookup is bounded, so it cannot hold Slack's ack", () => {
  it("a hanging users.info fails at the timeout, with no retry", async () => {
    const { url, hits } = await slackAt(() => {}); // never answers
    const t0 = Date.now();
    await expect(api(url, { timeout: 200 }).isHuman("U1")).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(hits.n).toBe(1); // the default client would retry up to 10 times over ~30 minutes
  });

  it("a 5xx is one attempt, not ten", async () => {
    const { url, hits } = await slackAt((_n, res) => json(res, { ok: false }, 500));
    await expect(api(url).isHuman("U1")).rejects.toThrow();
    expect(hits.n).toBe(1);
  });

  it("a rate-limited call is rejected at once instead of waiting out Retry-After", async () => {
    const { url, hits } = await slackAt((_n, res) => json(res, { ok: false, error: "ratelimited" }, 429, { "retry-after": "30" }));
    const t0 = Date.now();
    await expect(api(url).isHuman("U1")).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(hits.n).toBe(1);
  });

  it("the production timeout is at most half of Slack's 3 second ack deadline, leaving room for the write and the ack", () => {
    expect(LOOKUP_TIMEOUT_MS).toBeLessThanOrEqual(1500);
  });
});

describe("the lookup cache", () => {
  it("answers a repeat from memory for 10 minutes, then asks again; people and bots are both cached", async () => {
    let t = 1_000;
    const { url, hits } = await slackAt((_n, res) => json(res, { ok: true, user: { id: "U1", is_bot: false } }));
    const a = api(url, { now: () => t });
    expect(await a.isHuman("U1")).toBe(true);
    expect(await a.isHuman("U1")).toBe(true);
    expect(hits.n).toBe(1);
    t += 9 * 60_000;
    await a.isHuman("U1");
    expect(hits.n).toBe(1);
    t += 2 * 60_000;
    await a.isHuman("U1");
    expect(hits.n).toBe(2);
  });

  it("never caches a failure, so one bad moment does not block a member for 10 minutes", async () => {
    const { url, hits } = await slackAt((n, res) => (n === 1 ? json(res, { ok: false }, 500) : json(res, { ok: true, user: { id: "U1" } })));
    const a = api(url);
    await expect(a.isHuman("U1")).rejects.toThrow();
    expect(await a.isHuman("U1")).toBe(true);
    expect(hits.n).toBe(2);
  });
});

describe("isPrivateChannel (conversations.info)", () => {
  it.each([
    ["a private channel", { id: "C1", is_private: true }, true],
    ["a public channel", { id: "C1", is_private: false }, false],
    ["a response with no privacy flag is not private", { id: "C1" }, false],
    ["a missing channel object is not private", undefined, false],
  ])("%s", async (_n, channel, want) => {
    const { url } = await slackAt((_n2, res) => json(res, { ok: true, channel }));
    expect(await api(url).isPrivateChannel("C1")).toBe(want);
  });

  it("asks about the configured channel, and a Slack error is thrown so startup can explain it", async () => {
    let body = "";
    server = createServer((req, res) => { req.on("data", (c) => (body += c)); req.on("end", () => json(res, { ok: false, error: "missing_scope", needed: "groups:read" })); });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
    await expect(api(url).isPrivateChannel("C0000002B")).rejects.toMatchObject({ data: { error: "missing_scope" } });
    expect(body).toContain("C0000002B");
  });

  it("a hanging conversations.info fails at the lookup timeout, so startup cannot hang", async () => {
    const { url, hits } = await slackAt(() => {});
    await expect(api(url, { timeout: 200 }).isPrivateChannel("C1")).rejects.toThrow();
    expect(hits.n).toBe(1);
  });
});

describe("hidden refs travel as Slack message metadata", () => {
  it("postMessage sends the ref as metadata, and threadMessages asks for metadata and reads only our event type back", async () => {
    const bodies: string[] = [];
    server = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        bodies.push(`${req.url} ${decodeURIComponent(b)}`);
        if (req.url?.includes("chat.postMessage")) return json(res, { ok: true, ts: "1.1" });
        json(res, { ok: true, messages: [
          { ts: "1.1", user: "UBOT", text: "hi", metadata: { event_type: "slack_agent_ref", event_payload: { ref: "slack-ref:C1:1.0" } } },
          { ts: "1.2", user: "UBOT", text: "other", metadata: { event_type: "someone_else", event_payload: { ref: "slack-ref:C1:1.0" } } },
          { ts: "1.3", user: "U2", text: "plain" },
        ] });
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const a = api(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`);
    await a.postMessage({ channel: "C1", thread_ts: "1.0", text: "hi", ref: "slack-ref:C1:1.0" });
    const msgs = await a.threadMessages({ channel: "C1", thread_ts: "1.0" });
    expect(bodies[0]).toContain('"event_type":"slack_agent_ref"');
    expect(bodies[0]).toContain('"ref":"slack-ref:C1:1.0"');
    expect(bodies[1]).toContain("include_all_metadata=true");
    expect(msgs).toEqual([
      { ts: "1.1", user: "UBOT", text: "hi", ref: "slack-ref:C1:1.0" },
      { ts: "1.2", user: "UBOT", text: "other" },
      { ts: "1.3", user: "U2", text: "plain" },
    ]);
  });
});
