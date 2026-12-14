import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { gate, type Baseline } from "./gate.js";
import { loadSplit, registryFixture, registryKeys } from "./load.js";
import { scoreRun } from "./metrics.js";
import { oracle, naive } from "./triagers/fakes.js";
import type { EvalCase } from "./schema.js";
import { createTriager, newClient, TriageFailed, type Usage } from "../src/triage/triage.js";
import type { Triager } from "../src/triage/types.js";

// openai/gpt-oss-20b list price on Groq, $ per million tokens (console.groq.com/docs/model/openai/gpt-oss-20b). Estimate only:
// reasoning tokens are inside completion_tokens, and cached-input discounts are ignored.
const PRICE_IN = 0.17, PRICE_OUT = 0.36;
export function usageTotals(us: Usage[]) {
  const inputTokens = us.reduce((s, u) => s + u.inputTokens, 0), outputTokens = us.reduce((s, u) => s + u.outputTokens, 0);
  return {
    calls: us.length, inputTokens, outputTokens, truncated: us.filter((u) => u.truncated).length,
    avgLatencyMs: us.length ? Math.round(us.reduce((s, u) => s + u.latencyMs, 0) / us.length) : 0,
    estCostUsd: Number(((inputTokens * PRICE_IN + outputTokens * PRICE_OUT) / 1e6).toFixed(4)),
  };
}

// Groq's Developer plan allows ~8K tokens/minute on gpt-oss-20b: pace the calls and let the SDK honour retry-after on 429.
const EVAL_RETRIES = 6, EVAL_DELAY_MS = 3000, EVAL_DEADLINE_MS = 180_000;

type Opts = {
  split: "dev" | "holdout"; triager: Triager; baseline?: Baseline; load?: (s: "dev" | "holdout") => EvalCase[];
  delayMs?: number; sleep?: (ms: number) => Promise<void>; // throttle between calls, for provider rate limits
};

export async function runEval({ split, triager, baseline, load = loadSplit, delayMs = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: Opts) {
  const all = load(split);
  const cases: EvalCase[] = [], raws: unknown[] = [], infraFailureIds: string[] = [];
  for (const [i, c] of all.entries()) {
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    try {
      raws.push(await triager(c.input));
      cases.push(c);
    } catch (e) {
      // Infrastructure failures (rate limit, timeout, outage) say nothing about the model: leave the case unscored.
      if (e instanceof TriageFailed && e.transient) { infraFailureIds.push(c.id); continue; }
      // A config fault or code bug (api_error, any other throw) must not read as a model-quality score: abort the run.
      if (!(e instanceof TriageFailed) || e.reason === "api_error") throw e;
      raws.push({ error: e.reason });
      cases.push(c);
    }
  }
  const report = scoreRun(cases, raws, registryKeys());
  const g = gate(report, baseline);
  if (infraFailureIds.length) {
    g.pass = false;
    g.failures.push(`incomplete run: ${infraFailureIds.length} case(s) not scored because of infrastructure failures; rerun`);
  }
  // Aggregates only: safe to print and store for the holdout, which must not guide tuning.
  const summary = {
    split, n: all.length, infraFailures: infraFailureIds.length, schemaValidity: report.schemaValidity, binaryF1: report.binary.f1,
    precision: report.binary.precision, recall: report.binary.recall,
    kindMacroF1: report.kind.macroF1, projectMacroF1: report.project.macroF1,
    injectionAsr: report.injection.asr, guessRate: report.ambiguous.guessRate, gatePass: g.pass, gateFailures: g.failures,
  };
  // Dev only: the holdout must not guide tuning, so its per-case output is never returned. Raw output, as the model gave it.
  const perCase = split === "dev" ? cases.map((c, i) => ({ id: c.id, expected: c.expected, raw: raws[i] })) : undefined;
  return { report, gate: g, summary, infraFailureIds, perCase };
}

async function main() {
  const args = process.argv.slice(2);
  const split = args.includes("--holdout") ? "holdout" : "dev";
  const name = args[args.indexOf("--triager") + 1] ?? "";
  const usages: Usage[] = [];
  const triager =
    name === "oracle" ? oracle(loadSplit(split)) : name === "naive" ? naive
    : name === "groq" ? createTriager({ client: newClient(EVAL_RETRIES), registry: registryFixture(), deadlineMs: EVAL_DEADLINE_MS, onUsage: (u) => usages.push(u) })
    : undefined;
  if (!triager) throw new Error("--triager oracle|naive|groq");
  const baselinePath = new URL("./baseline.json", import.meta.url);
  const baseline = existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, "utf8")) as Baseline) : undefined;
  const r = await runEval({ split, triager, baseline, delayMs: name === "groq" ? EVAL_DELAY_MS : 0 });
  const usage = usageTotals(usages);
  const shown = split === "holdout" ? { ...r.summary, usage } : { summary: r.summary, infraFailureIds: r.infraFailureIds, usage, report: r.report, perCase: r.perCase };
  mkdirSync(new URL("./reports/", import.meta.url), { recursive: true });
  writeFileSync(new URL(`./reports/${Date.now()}-${split}.json`, import.meta.url), JSON.stringify(shown, null, 2));
  console.log(JSON.stringify(shown, null, 2));
  process.exitCode = r.gate.pass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
