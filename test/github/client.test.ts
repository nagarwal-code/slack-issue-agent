import { describe, expect, it } from "vitest";
import { buildIssueBody } from "../../src/github/body.js";
import { createGitHub } from "../../src/github/client.js";

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error | "hang";

// A scripted fetch: each request consumes the next reply and is recorded, so tests can count POSTs.
function fake(script: Reply[], opts: { timeoutMs?: number } = {}) {
  const calls: { url: string; method: string; body?: any; redirect?: string }[] = [];
  const fetch = async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined, redirect: init?.redirect });
    const r = script.shift();
    if (r === "hang") return new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason))); // the real TimeoutError
    if (!r) throw new Error(`unscripted request: ${String(url)}`);
    if (r instanceof Error) throw r;
    const raw = typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {});
    return new Response(raw, { status: r.status, headers: { "content-type": "application/json", ...r.headers } });
  };
  return { gh: createGitHub({ token: "ghp_SECRET_TOKEN", fetch: fetch as typeof globalThis.fetch, ...opts }), calls };
}

const args = { owner: "saksham-ancilar", repo: "shopsy-web", title: "Login slow", body: "b", labels: ["bug"], assignee: "saksham-ancilar" };
const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === "POST").length;
const created = { status: 201, body: { number: 7, html_url: "https://github.com/saksham-ancilar/shopsy-web/issues/7" } };

describe("createIssue outcomes (plan section 4)", () => {
  it("201 with a parsable body: created, one POST, request carries only what the caller passed", async () => {
    const { gh, calls } = fake([created]);
    expect(await gh.createIssue(args)).toEqual({ kind: "created", number: 7, url: created.body.html_url });
    expect(posts(calls)).toBe(1);
    expect(calls[0]!.url).toContain("/repos/saksham-ancilar/shopsy-web/issues");
    expect(calls[0]!.body).toEqual({ title: "Login slow", body: "b", labels: ["bug"], assignees: ["saksham-ancilar"] });
  });

  it.each([
    ["not JSON", { status: 201, body: "<html>oops</html>" }],
    ["no number", { status: 201, body: { html_url: "https://github.com/x/y/issues/1" } }],
    ["no url", { status: 201, body: { number: 3 } }],
    ["a non-201 success", { status: 200, body: { number: 3, html_url: "https://github.com/x/y/issues/3" } }],
  ] as [string, Reply][])("a created response with %s is ambiguous, never created", async (_n, reply) => {
    const { gh, calls } = fake([reply]);
    expect((await gh.createIssue(args)).kind).toBe("ambiguous");
    expect(posts(calls)).toBe(1);
  });

  it.each([401, 404, 422, 403])("%i is a definite failure and is not retried", async (status) => {
    const { gh, calls } = fake([{ status, body: { message: "nope" } }]);
    expect(await gh.createIssue(args)).toEqual({ kind: "failed", status });
    expect(posts(calls)).toBe(1);
  });

  it.each([
    ["429", { status: 429, headers: { "retry-after": "30" } }, 30],
    ["403 with the primary rate limit exhausted", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60) } }, undefined],
    ["403 with retry-after (secondary limit)", { status: 403, headers: { "retry-after": "45" } }, 45],
  ] as [string, Reply, number | undefined][])("%s: rate limited (definite not-created), one POST", async (_n, reply, retryAfterSec) => {
    const { gh, calls } = fake([reply]);
    const out = await gh.createIssue(args);
    expect(out.kind).toBe("rate_limited");
    if (retryAfterSec !== undefined) expect(out).toMatchObject({ retryAfterSec });
    expect(posts(calls)).toBe(1);
  });

  it.each([500, 502, 503, 504])("%i is ambiguous and there is exactly one POST (no hidden retry)", async (status) => {
    const { gh, calls } = fake([{ status }, created, created]);
    expect((await gh.createIssue(args)).kind).toBe("ambiguous");
    expect(posts(calls)).toBe(1);
  });

  it.each([408, 400, 301])("%i is not in the definite lists, so it is treated as ambiguous", async (status) => {
    const { gh, calls } = fake([{ status }]);
    expect((await gh.createIssue(args)).kind).toBe("ambiguous");
    expect(posts(calls)).toBe(1);
  });

  it.each([
    ["a connection reset", new TypeError("fetch failed")],
    ["an abort/timeout", Object.assign(new Error("aborted"), { name: "AbortError" })],
    ["any other throw", new Error("boom")],
  ])("%s is ambiguous with one POST", async (_n, err) => {
    const { gh, calls } = fake([err, created]);
    expect((await gh.createIssue(args)).kind).toBe("ambiguous");
    expect(posts(calls)).toBe(1);
  });

  it("a stalled request is aborted by the deadline and reported as ambiguous, with one POST", async () => {
    const { gh, calls } = fake(["hang", created], { timeoutMs: 20 });
    expect((await gh.createIssue(args)).kind).toBe("ambiguous");
    expect(posts(calls)).toBe(1);
  });

  it("never follows redirects: a 3xx must not turn into another request", async () => {
    const { gh, calls } = fake([created]);
    await gh.createIssue(args);
    expect(calls[0]!.redirect).toBe("error");
  });

  it.each([
    ["-5", undefined], ["abc", undefined], ["Wed, 21 Oct 2026 07:28:00 GMT", undefined], ["1.5", undefined],
    ["0", 1], ["30", 30], ["99999", 3600],
  ] as [string, number | undefined][])("retry-after %j is parsed strictly and clamped to 1..3600 s", async (value, expected) => {
    const out = await fake([{ status: 429, headers: { "retry-after": value } }]).gh.createIssue(args);
    expect(out).toEqual(expected === undefined ? { kind: "rate_limited" } : { kind: "rate_limited", retryAfterSec: expected });
  });

  it("an empty retry-after on a 403 is not a rate limit signal", async () => {
    expect(await fake([{ status: 403, headers: { "retry-after": "" } }]).gh.createIssue(args)).toEqual({ kind: "failed", status: 403 });
  });

  it.each([
    ["number 0", { number: 0, html_url: "https://github.com/saksham-ancilar/shopsy-web/issues/0" }],
    ["a fractional number", { number: 1.5, html_url: "https://github.com/saksham-ancilar/shopsy-web/issues/1" }],
    ["a url for a different repo", { number: 7, html_url: "https://github.com/evil/other/issues/7" }],
    ["a url for a different number", { number: 7, html_url: "https://github.com/saksham-ancilar/shopsy-web/issues/8" }],
  ])("a 201 with %s is ambiguous", async (_n, body) => {
    expect((await fake([{ status: 201, body }]).gh.createIssue(args)).kind).toBe("ambiguous");
  });

  it("410 (issues disabled) is a definite failure: nothing was created", async () => {
    expect(await fake([{ status: 410, body: { message: "Issues are disabled for this repo" } }]).gh.createIssue(args)).toEqual({ kind: "failed", status: 410 });
  });

  it.each(["You have exceeded a secondary rate limit.", "You have triggered an abuse detection mechanism."])(
    "a bare 403 whose message says %j is a rate limit, not a permanent failure", async (message) => {
      expect((await fake([{ status: 403, body: { message } }]).gh.createIssue(args)).kind).toBe("rate_limited");
    });

  it("a 403 about permissions stays a definite failure", async () => {
    expect(await fake([{ status: 403, body: { message: "Resource not accessible by personal access token" } }]).gh.createIssue(args)).toEqual({ kind: "failed", status: 403 });
  });

  it.each([["JSON null", "null"], ["an empty body", ""], ["a JSON array", "[]"]])("a 201 with %s is ambiguous and never throws", async (_n, raw) => {
    const { gh, calls } = fake([{ status: 201, body: raw }]);
    expect((await gh.createIssue(args)).kind).toBe("ambiguous");
    expect(posts(calls)).toBe(1);
  });

  it("clips an over-long title to GitHub's 256 characters without splitting an emoji", async () => {
    const { gh, calls } = fake([created]);
    await gh.createIssue({ ...args, title: "😀".repeat(300) });
    const sent = calls[0]!.body.title as string;
    expect(sent.length).toBeLessThanOrEqual(256);
    expect(sent).not.toMatch(/[\ud800-\udbff]$/);
  });

  it("never puts the token or response headers into an outcome", async () => {
    const { gh } = fake([{ status: 500, headers: { "x-secret": "ghp_SECRET_TOKEN" } }]);
    expect(JSON.stringify(await gh.createIssue(args))).not.toContain("ghp_SECRET_TOKEN");
  });

  it("omits labels and assignees from the request when none are given", async () => {
    const { gh, calls } = fake([created]);
    await gh.createIssue({ owner: "o", repo: "r", title: "t", body: "b" });
    expect(calls[0]!.body).toEqual({ title: "t", body: "b" });
  });
});

const ref = { channel: "C0123ABCD", ts: "1700000000.000100" };
const issue = (n: number, body: string, extra: object = {}) => ({ number: n, html_url: `https://github.com/o/r/issues/${n}`, body, ...extra });
const mine = (n: number) => issue(n, buildIssueBody({ ...ref, original: "x", summary: "s" }));
const find = { owner: "o", repo: "r", since: "2026-12-14T10:00:00Z", ref };
const me = { status: 200, body: { login: "saksham-ancilar" } } as const;
const next = '<https://api.github.com/repositories/1/issues?page=2>; rel="next"';

describe("findByMarker (reconciliation listing, plan section 4)", () => {
  it("filters by the token's own login (never a caller-supplied creator), state=all and since; returns only our marker", async () => {
    const other = issue(7, buildIssueBody({ channel: "C9999ZZZZ", ts: "1700000001.000100", original: "y", summary: "s" }));
    const { gh, calls } = fake([me, { status: 200, body: [mine(5), issue(6, "unrelated"), other] }]);
    expect(await gh.findByMarker(find)).toEqual({ complete: true, matches: [{ number: 5, url: "https://github.com/o/r/issues/5" }] });
    expect(new URL(calls[0]!.url).pathname).toBe("/user");
    const q = new URL(calls[1]!.url).searchParams;
    expect(q.get("state")).toBe("all");
    // 5 minutes earlier than asked: our clock may run ahead of GitHub's, and a skipped issue would read as "absent"
    expect(Date.parse(q.get("since")!)).toBe(Date.parse(find.since) - 5 * 60_000);
    expect(q.get("creator")).toBe("saksham-ancilar");
    expect(posts(calls)).toBe(0);
  });

  it("uses the stored creator when given (the login recorded before the create), without asking GitHub who we are", async () => {
    const { gh, calls } = fake([{ status: 200, body: [mine(5)] }]);
    expect(await gh.findByMarker({ ...find, creator: "old-bot" })).toMatchObject({ complete: true, matches: [{ number: 5 }] });
    expect(calls.some((c) => new URL(c.url).pathname === "/user")).toBe(false);
    expect(new URL(calls[0]!.url).searchParams.get("creator")).toBe("old-bot");
  });

  it("exposes the token's login (looked up once) so the caller can store it before a create", async () => {
    const { gh, calls } = fake([me]);
    expect(await gh.login()).toBe("saksham-ancilar");
    expect(await gh.login()).toBe("saksham-ancilar");
    expect(calls).toHaveLength(1);
  });

  it("looks the login up once, not on every listing", async () => {
    const { gh, calls } = fake([me, { status: 200, body: [] }, { status: 200, body: [] }]);
    await gh.findByMarker(find);
    await gh.findByMarker(find);
    expect(calls.filter((c) => new URL(c.url).pathname === "/user")).toHaveLength(1);
  });

  it("if the login cannot be established the listing is incomplete, never an empty match", async () => {
    expect((await fake([{ status: 401 }]).gh.findByMarker(find)).complete).toBe(false);
  });

  it("follows pagination to the end", async () => {
    const { gh, calls } = fake([me, { status: 200, body: [issue(1, "a")], headers: { link: next } }, { status: 200, body: [mine(2)] }]);
    expect(await gh.findByMarker(find)).toMatchObject({ complete: true, matches: [{ number: 2 }] });
    expect(calls).toHaveLength(3);
  });

  it("returns every match, so the caller can send two matches to a human", async () => {
    const { gh } = fake([me, { status: 200, body: [mine(1), mine(2)] }]);
    expect(await gh.findByMarker(find)).toMatchObject({ complete: true, matches: [{ number: 1 }, { number: 2 }] });
  });

  it("ignores pull requests and issues whose marker is not the trailing line", async () => {
    const spoof = issue(3, `${buildIssueBody({ ...ref, original: "x", summary: "s" })}\nextra`);
    const { gh } = fake([me, { status: 200, body: [issue(1, mine(1).body, { pull_request: {} }), spoof] }]);
    expect(await gh.findByMarker(find)).toEqual({ complete: true, matches: [] });
  });

  it.each([500, 409, 404])("a %i on a later page means incomplete, never 'no match'", async (status) => {
    const { gh } = fake([me, { status: 200, body: [issue(1, "a")], headers: { link: next } }, { status }]);
    expect((await gh.findByMarker(find)).complete).toBe(false);
  });

  it("a network error or an unreadable repo is incomplete", async () => {
    expect((await fake([me, new TypeError("fetch failed")]).gh.findByMarker(find)).complete).toBe(false);
    expect((await fake([me, { status: 404 }]).gh.findByMarker(find)).complete).toBe(false);
  });

  it("stops at maxPages and reports the listing as truncated, not complete", async () => {
    const { gh, calls } = fake([me, { status: 200, body: [issue(1, "a")], headers: { link: next } }, { status: 200, body: [] }]);
    expect(await gh.findByMarker({ ...find, maxPages: 1 })).toEqual({ complete: false, error: "truncated" });
    expect(calls).toHaveLength(2);
  });

  it("a stalled request is aborted and the listing is incomplete", async () => {
    expect((await fake([me, "hang"], { timeoutMs: 20 }).gh.findByMarker(find)).complete).toBe(false);
  });
});

describe("issueCounts (read-only, for questions)", () => {
  const repos = [{ owner: "saksham-ancilar", repo: "shopsy-web" }, { owner: "saksham-ancilar", repo: "shopsy-mobile" }];
  const ok = { status: 200, body: { data: { r0: { open: { totalCount: 3 }, closed: { totalCount: 5 } }, r1: { open: { totalCount: 0 }, closed: { totalCount: 2 } } } } };

  it("makes one GraphQL query (no mutation), with repos only as variables, and returns open and closed per repo", async () => {
    const { gh, calls } = fake([ok]);
    expect(await gh.issueCounts(repos)).toEqual([{ ...repos[0], open: 3, closed: 5 }, { ...repos[1], open: 0, closed: 2 }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.github.com/graphql");
    expect(calls[0]!.body.query).toMatch(/^query\b/);
    expect(calls[0]!.body.query).not.toMatch(/mutation|saksham|shopsy/i);
    expect(calls[0]!.body.query).toContain("issues(states: OPEN)"); // issues only: pull requests are a separate connection
    expect(calls[0]!.body.variables).toMatchObject({ o0: "saksham-ancilar", n0: "shopsy-web", o1: "saksham-ancilar", n1: "shopsy-mobile" });
  });

  it("throws on GraphQL errors, a missing repo or a non-integer count, so no number is ever made up", async () => {
    await expect(fake([{ status: 200, body: { errors: [{ message: "nope" }] } }]).gh.issueCounts(repos)).rejects.toThrow();
    await expect(fake([{ status: 200, body: { data: { r0: ok.body.data.r0, r1: null } } }]).gh.issueCounts(repos)).rejects.toThrow();
    await expect(fake([{ status: 200, body: { data: { ...ok.body.data, r1: { open: { totalCount: "2" }, closed: { totalCount: 1 } } } } }]).gh.issueCounts(repos)).rejects.toThrow();
    await expect(fake([{ status: 502, body: {} }]).gh.issueCounts(repos)).rejects.toThrow();
  });
});
