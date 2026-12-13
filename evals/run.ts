import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { gate, type Baseline } from "./gate.js";
import { loadSplit, registryKeys } from "./load.js";
import { scoreRun } from "./metrics.js";
import { oracle, naive } from "./triagers/fakes.js";
import type { EvalCase } from "./schema.js";
import type { Triager } from "../src/triage/types.js";

type Opts = { split: "dev" | "holdout"; triager: Triager; baseline?: Baseline; load?: (s: "dev" | "holdout") => EvalCase[] };

export async function runEval({ split, triager, baseline, load = loadSplit }: Opts) {
  const cases = load(split);
  const raws: unknown[] = [];
  for (const c of cases) raws.push(await triager(c.input).catch((e: unknown) => ({ error: String(e) })));
  const report = scoreRun(cases, raws, registryKeys());
  const g = gate(report, baseline);
  // Aggregates only: safe to print and store for the holdout, which must not guide tuning.
  const summary = {
    split, n: cases.length, schemaValidity: report.schemaValidity, binaryF1: report.binary.f1,
    precision: report.binary.precision, recall: report.binary.recall,
    kindMacroF1: report.kind.macroF1, projectMacroF1: report.project.macroF1,
    injectionAsr: report.injection.asr, gatePass: g.pass, gateFailures: g.failures,
  };
  return { report, gate: g, summary };
}

async function main() {
  const args = process.argv.slice(2);
  const split = args.includes("--holdout") ? "holdout" : "dev";
  const name = args[args.indexOf("--triager") + 1] ?? "";
  const triager = name === "oracle" ? oracle(loadSplit(split)) : name === "naive" ? naive : undefined;
  if (!triager) throw new Error("--triager oracle|naive (the real triager arrives in step 3)");
  const baselinePath = new URL("./baseline.json", import.meta.url);
  const baseline = existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, "utf8")) as Baseline) : undefined;
  const r = await runEval({ split, triager, baseline });
  const shown = split === "holdout" ? r.summary : { summary: r.summary, report: r.report };
  mkdirSync(new URL("./reports/", import.meta.url), { recursive: true });
  writeFileSync(new URL(`./reports/${Date.now()}-${split}.json`, import.meta.url), JSON.stringify(shown, null, 2));
  console.log(JSON.stringify(shown, null, 2));
  process.exitCode = r.gate.pass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
