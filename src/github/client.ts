import { Octokit } from "@octokit/rest";
import { parseMarker, truncate, type SlackRef } from "./body.js";

// Outcome classes from docs/plan.md section 4. Anything not provably one of the first three is ambiguous.
export type CreateOutcome =
  | { kind: "created"; number: number; url: string }
  | { kind: "failed"; status: number } // 401, 403, 404, 422: definite failure, never retried
  | { kind: "rate_limited"; retryAfterSec?: number } // definite not-created; reconcile before any retry
  | { kind: "ambiguous" }; // timeout, reset, 5xx, unparsable body or anything unknown: reconcile first, never retry directly

export type FindOutcome =
  | { complete: true; matches: { number: number; url: string }[] }
  | { complete: false; error: "request_failed" | "truncated" }; // never to be read as "no match"

type Created = { owner: string; repo: string; title: string; body: string; labels?: string[]; assignee?: string };
type Find = { owner: string; repo: string; since: string; ref: SlackRef; maxPages?: number; creator?: string };

const statusOf = (e: unknown) => (typeof (e as { status?: unknown })?.status === "number" ? (e as { status: number }).status : undefined);
const header = (e: unknown, name: string) => (e as { response?: { headers?: Record<string, string | undefined> } })?.response?.headers?.[name];

function classify(e: unknown): CreateOutcome {
  const status = statusOf(e);
  if (status === undefined) return { kind: "ambiguous" }; // a non-HTTP throw: abort, reset, a bug
  const raw = header(e, "retry-after");
  const hasRetryAfter = raw !== undefined && raw !== "";
  // A secondary rate limit can arrive as a bare 403 identified only by its message.
  const message = String((e as { message?: unknown })?.message ?? "");
  const limited = status === 429 || (status === 403 && (hasRetryAfter || header(e, "x-ratelimit-remaining") === "0" || /rate limit|abuse/i.test(message)));
  if (limited) {
    // Whole seconds only (not an HTTP date, not negative), clamped so a bad header cannot park an item for days.
    return { kind: "rate_limited", ...(raw !== undefined && /^\d+$/.test(raw) ? { retryAfterSec: Math.min(3600, Math.max(1, Number(raw))) } : {}) };
  }
  if ([401, 403, 404, 410, 422].includes(status)) return { kind: "failed", status }; // 410: issues disabled, nothing created
  return { kind: "ambiguous" };
}

const SINCE_MARGIN_MS = 5 * 60_000;

type Listed = { number: number; html_url: string; body?: string | null; pull_request?: unknown };

// @octokit/rest has no retry or throttle plugin, and none is added: the create call must run at most once per
// attempt. The `octokit` meta package bundles plugin-retry, which would silently re-POST on a 5xx.
// Redirects are refused (a 3xx must not become another request), and every request has a deadline.
export function createGitHub({ token, fetch, timeoutMs = 30_000 }: { token: string; fetch?: typeof globalThis.fetch; timeoutMs?: number }) {
  const octokit = new Octokit({ auth: token, request: { redirect: "error", ...(fetch ? { fetch } : {}) } });
  const deadline = () => ({ signal: AbortSignal.timeout(timeoutMs) });
  let login: string | undefined;

  // The listing must filter by the token's own login: a wrong creator would look like "no match" and invite a duplicate.
  async function whoami(): Promise<string> {
    if (login) return login;
    const l = ((await octokit.request("GET /user", { request: deadline() })).data as { login?: unknown }).login;
    if (typeof l !== "string" || !l) throw new Error("no login");
    return (login = l);
  }

  return {
    // Read-only, for questions: one GraphQL query (never a mutation) for open and closed issue counts per repo. Pull requests
    // are a separate connection, so they are not counted. Repos come from the registry and travel only as variables.
    // Throws on anything it cannot read exactly, so a caller never shows a made-up number.
    async issueCounts(repos: readonly { owner: string; repo: string }[]): Promise<{ owner: string; repo: string; open: number; closed: number }[]> {
      const vars = Object.fromEntries(repos.flatMap((r, i) => [[`o${i}`, r.owner], [`n${i}`, r.repo]]));
      const query = `query(${repos.map((_, i) => `$o${i}: String!, $n${i}: String!`).join(", ")}) {
${repos.map((_, i) => `  r${i}: repository(owner: $o${i}, name: $n${i}) { open: issues(states: OPEN) { totalCount } closed: issues(states: CLOSED) { totalCount } }`).join("\n")}
}`;
      const data = await octokit.graphql<Record<string, { open?: { totalCount?: unknown }; closed?: { totalCount?: unknown } } | null>>(query, { ...vars, request: deadline() });
      return repos.map((r, i) => {
        const open = data?.[`r${i}`]?.open?.totalCount, closed = data?.[`r${i}`]?.closed?.totalCount;
        if (!Number.isInteger(open) || !Number.isInteger(closed)) throw new Error("issue counts unreadable");
        return { ...r, open: open as number, closed: closed as number };
      });
    },

    // Owner, repo, labels and assignee come from the registry (caller), never from model output.
    async createIssue({ owner, repo, title, body, labels, assignee }: Created): Promise<CreateOutcome> {
      let res;
      try {
        res = await octokit.rest.issues.create({
          owner, repo, title: truncate(title, 256, "…"), body, // GitHub rejects titles over 256 characters
          ...(labels?.length ? { labels } : {}),
          ...(assignee ? { assignees: [assignee] } : {}),
          request: deadline(),
        });
      } catch (e) {
        return classify(e);
      }
      // The POST has already happened, so nothing below may throw: any surprise is ambiguous, to be reconciled.
      try {
        const d = res.data as { number?: unknown; html_url?: unknown } | string | null;
        // Accept only a 201 that names the issue we just asked for; anything else is reconciled, not trusted.
        if ((res.status as number) !== 201 || d === null || typeof d !== "object" || !Number.isInteger(d.number) || (d.number as number) < 1 || typeof d.html_url !== "string") {
          return { kind: "ambiguous" };
        }
        const n = d.number as number;
        if (d.html_url.toLowerCase() !== `https://github.com/${owner}/${repo}/issues/${n}`.toLowerCase()) return { kind: "ambiguous" };
        return { kind: "created", number: n, url: d.html_url };
      } catch {
        return { kind: "ambiguous" };
      }
    },

    login: whoami,

    // Reconciliation listing: the list endpoint (not search, which is eventually consistent), state=all, paginated
    // to the end by following Link headers ourselves (Octokit's iterator swallows a 409 as an empty page).
    // Any failure or truncation is `complete: false`, which the caller must never treat as "absent".
    // `creator` is the login stored when the create was attempted: a rotated token must not change who we look for.
    async findByMarker({ owner, repo, since, ref, maxPages = 50, creator: given }: Find): Promise<FindOutcome> {
      const matches: { number: number; url: string }[] = [];
      try {
        const creator = given ?? (await whoami());
        // Our clock may run ahead of GitHub's, and an issue skipped by `since` would read as "absent": widen the window.
        const sinceWithMargin = new Date(Date.parse(since) - SINCE_MARGIN_MS).toISOString();
        let next: string | undefined;
        for (let pages = 1; ; pages++) {
          const res = next
            ? await octokit.request({ method: "GET", url: next, request: deadline() })
            : await octokit.request("GET /repos/{owner}/{repo}/issues", { owner, repo, state: "all", since: sinceWithMargin, creator, per_page: 100, request: deadline() });
          if (!Array.isArray(res.data)) return { complete: false, error: "request_failed" };
          for (const i of res.data as Listed[]) {
            if (i.pull_request) continue;
            const m = parseMarker(i.body ?? "");
            if (m && m.channel === ref.channel && m.ts === ref.ts) matches.push({ number: i.number, url: i.html_url });
          }
          next = /<([^>]+)>;\s*rel="next"/.exec(String(res.headers.link ?? ""))?.[1];
          if (!next) return { complete: true, matches };
          if (!next.startsWith("https://api.github.com/")) return { complete: false, error: "request_failed" }; // never send the token elsewhere
          if (pages >= maxPages) return { complete: false, error: "truncated" };
        }
      } catch {
        return { complete: false, error: "request_failed" };
      }
    },
  };
}
