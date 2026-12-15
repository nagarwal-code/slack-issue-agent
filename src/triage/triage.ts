import Groq from "groq-sdk";
import { logger } from "../logger.js";
import { buildSystemPrompt, buildUserTurn, outputJsonSchema } from "./prompt.js";
import type { Triager } from "./types.js";

export const MODEL = "openai/gpt-oss-20b";

// timeout, rate_limited and unavailable are infrastructure failures: they say nothing about the model.
// bad_request (a 400, e.g. json_validate_failed) is the model's output being rejected, so it is scored against the model.
// api_error (401, 403, 404, 413, a code bug) is a config or request fault: callers must surface it, not score it.
export type FailReason = "max_tokens" | "bad_json" | "bad_request" | "timeout" | "rate_limited" | "unavailable" | "api_error";
const TRANSIENT: readonly FailReason[] = ["timeout", "rate_limited", "unavailable"];

export class TriageFailed extends Error {
  override name = "TriageFailed";
  constructor(public reason: FailReason, options?: { cause?: unknown }) {
    super(`triage failed: ${reason}`, options);
  }
  get transient() {
    return TRANSIENT.includes(this.reason);
  }
}

export type Usage = { inputTokens: number; outputTokens: number; latencyMs: number; truncated: boolean };

// The SDK sleeps the full retry-after header with no cap, so every call also gets a wall-clock deadline.
const DEADLINE_MS = 90_000;
const DEADLINE = new Error("deadline"); // sentinel: only this (or the SDK's own abort error) means our deadline fired

// Production uses 1 retry (the plan's "retry once on 429, 5xx, timeout"); the eval passes more so it rides out rate limits.
// The SDK waits for retry-after on 429. Validation failures are never retried here.
export const newClient = (maxRetries = 1) => new Groq({ maxRetries, timeout: 30_000 });

function failure(e: unknown): TriageFailed {
  // Order matters: the timeout error is a subclass of the connection error.
  if (e instanceof Groq.APIConnectionTimeoutError || (e instanceof Groq.APIError && e.status === 408)) return new TriageFailed("timeout", { cause: e });
  if (e instanceof Groq.BadRequestError) return new TriageFailed("bad_request", { cause: e });
  if (e instanceof Groq.RateLimitError) return new TriageFailed("rate_limited", { cause: e });
  if (e instanceof Groq.InternalServerError || e instanceof Groq.APIConnectionError) return new TriageFailed("unavailable", { cause: e });
  return new TriageFailed("api_error", { cause: e });
}

type Opts = {
  client: Pick<Groq, "chat">;
  registry: Record<string, string>;
  model?: string;
  effort?: "low" | "medium" | "high";
  onUsage?: (u: Usage) => void;
  deadlineMs?: number;
};

type Call = { system: string; user: string; schema: Record<string, unknown>; name: string; maxTokens: number; truncated?: boolean };

// One schema-constrained JSON completion. No tools, no loop: shared by triage and question answering, so both get the same
// deadline, failure mapping and token logging. Returns the raw parsed JSON; callers validate it.
export async function callJson(
  { client, model = MODEL, effort = "medium", onUsage, deadlineMs = DEADLINE_MS }: Omit<Opts, "registry">,
  c: Call,
): Promise<unknown> {
  const t0 = Date.now();
  let res;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), deadlineMs);
  try {
    // Race the abort too: the SDK's retry-after sleep does not observe the signal.
    const expired = new Promise<never>((_, reject) => ctl.signal.addEventListener("abort", () => reject(DEADLINE), { once: true }));
    res = await Promise.race([expired, client.chat.completions.create({
      model,
      max_completion_tokens: c.maxTokens, // reasoning tokens count against this
      reasoning_effort: effort,
      include_reasoning: false,
      messages: [{ role: "system", content: c.system }, { role: "user", content: c.user }],
      response_format: { type: "json_schema", json_schema: { name: c.name, strict: true, schema: c.schema } },
    }, { signal: ctl.signal })]);
  } catch (e) {
    // Our own deadline (or the abort it triggers in the SDK) is a timeout; any other error keeps its own mapping.
    throw e === DEADLINE || (ctl.signal.aborted && e instanceof Groq.APIUserAbortError) ? new TriageFailed("timeout", { cause: e }) : failure(e);
  } finally {
    clearTimeout(timer);
  }
  const usage = {
    inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: res.usage?.completion_tokens ?? 0,
    latencyMs: Date.now() - t0, truncated: c.truncated ?? false,
  };
  logger.debug({ model, call: c.name, ...usage }, "model call");
  onUsage?.(usage);
  const choice = res.choices[0];
  if (choice?.finish_reason === "length") throw new TriageFailed("max_tokens");
  try {
    return JSON.parse(choice?.message.content ?? "");
  } catch (e) {
    throw new TriageFailed("bad_json", { cause: e });
  }
}

// Pure function: no tools, no loop. Returns the raw parsed JSON; callers run validateTriage on it.
export function createTriager({ registry, ...opts }: Opts): Triager {
  const system = buildSystemPrompt(registry);
  const schema = outputJsonSchema(Object.keys(registry));
  return async (input) => {
    const turn = buildUserTurn(input);
    return callJson(opts, { system, user: turn.content, schema, name: "triage", maxTokens: 2000, truncated: turn.truncated });
  };
}
