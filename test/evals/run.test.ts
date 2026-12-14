import { describe, expect, it } from "vitest";
import { loadSplit } from "../../evals/load.js";
import { runEval, usageTotals } from "../../evals/run.js";
import { naive, oracle } from "../../evals/triagers/fakes.js";
import { TriageFailed } from "../../src/triage/triage.js";
import type { Triager } from "../../src/triage/types.js";

const dev = loadSplit("dev");

describe("runEval", () => {
  it("oracle triager scores perfectly and passes the gate", async () => {
    const r = await runEval({ split: "dev", triager: oracle(dev) });
    expect(r.report.binary.f1).toBe(1);
    expect(r.report.project.macroF1).toBe(1);
    expect(r.gate.pass).toBe(true);
  });

  it("oracle passes the gate on the holdout too, with a guess rate of 0", async () => {
    const hold = loadSplit("holdout");
    const r = await runEval({ split: "holdout", triager: oracle(hold) });
    expect(r.gate.pass).toBe(true);
    expect(r.report.ambiguous.total).toBeGreaterThan(0);
    expect(r.summary.guessRate).toBe(0);
  });

  it.each(["dev", "holdout"] as const)("naive triager guesses a project on every %s ambiguous case and fails the gate on guess rate", async (split) => {
    const r = await runEval({ split, triager: naive });
    expect(r.report.ambiguous.guessRate).toBe(1);
    expect(r.gate.failures.join()).toMatch(/guess rate/);
    expect(r.gate.pass).toBe(false);
  });

  it("an infrastructure-failed ambiguous case is left unscored, not counted as a guess or an abstention", async () => {
    const amb = dev.find((c) => c.category === "ambiguous_project")!;
    const ok = oracle(dev);
    const r = await runEval({ split: "dev", triager: async (i) => { if (i.text === amb.input.text && i.threadText === amb.input.threadText) throw new TriageFailed("timeout"); return ok(i); } });
    expect(r.report.ambiguous.total).toBe(dev.filter((c) => c.category === "ambiguous_project").length - 1);
    expect(r.report.ambiguous.guessRate).toBe(0);
    expect(r.gate.pass).toBe(false); // incomplete run
  });

  it("naive triager is measurably worse and fails the gate", async () => {
    const r = await runEval({ split: "dev", triager: naive });
    expect(r.report.binary.f1).toBeLessThan(1);
    expect(r.gate.pass).toBe(false);
  });

  describe("per-case output (diagnosis)", () => {
    it("dev returns the expected label and the raw model output for every scored case, in order", async () => {
      const r = await runEval({ split: "dev", triager: oracle(dev) });
      expect(r.perCase).toHaveLength(dev.length);
      expect(r.perCase![0]).toMatchObject({ id: dev[0]!.id, expected: dev[0]!.expected, raw: { decision: dev[0]!.expected.decision } });
    });

    it("a model-caused failure is recorded as its error, and an infrastructure-failed case is not invented", async () => {
      const t: Triager = async (i) => { if (i.text === dev[0]!.input.text) throw new TriageFailed("bad_json"); if (i.text === dev[1]!.input.text) throw new TriageFailed("timeout"); return oracle(dev)(i); };
      const r = await runEval({ split: "dev", triager: t });
      expect(r.perCase![0]).toMatchObject({ id: dev[0]!.id, raw: { error: "bad_json" } });
      expect(r.perCase!.map((c) => c.id)).not.toContain(dev[1]!.id);
    });

    it("the holdout run never returns per-case output", async () => {
      const hold = loadSplit("holdout");
      const r = await runEval({ split: "holdout", triager: oracle(hold) });
      expect(r.perCase).toBeUndefined();
    });
  });

  it("the dev run never loads the holdout split", async () => {
    const seen: string[] = [];
    await runEval({ split: "dev", triager: oracle(dev), load: (s) => (seen.push(s), loadSplit(s)) });
    expect(seen).toEqual(["dev"]);
  });

  describe("infrastructure failures", () => {
    const failing = (reason: ConstructorParameters<typeof TriageFailed>[0], id: string): Triager => {
      const ok = oracle(dev);
      return async (input) => {
        if (dev.find((c) => c.id === id)!.input.text === input.text) throw new TriageFailed(reason);
        return ok(input);
      };
    };

    it("a transient failure is not scored: metrics stay model-only, and the run is flagged incomplete", async () => {
      const r = await runEval({ split: "dev", triager: failing("rate_limited", "bug-01") });
      expect(r.report.schemaValidity).toBe(1);
      expect(r.report.binary.f1).toBe(1);
      expect(r.infraFailureIds).toEqual(["bug-01"]);
      expect(r.summary.infraFailures).toBe(1);
      expect(r.gate.pass).toBe(false);
      expect(r.gate.failures.join()).toMatch(/incomplete/);
    });

    it("a model-caused failure still counts against the model", async () => {
      const r = await runEval({ split: "dev", triager: failing("bad_json", "bug-01") });
      expect(r.report.schemaValidity).toBeLessThan(1);
      expect(r.infraFailureIds).toEqual([]);
    });

    it.each([["api_error"], ["bad_request"]] as const)("%s: a config or request fault is surfaced, not silently scored", async (reason) => {
      const run = runEval({ split: "dev", triager: failing(reason, "bug-01") });
      if (reason === "api_error") await expect(run).rejects.toMatchObject({ reason });
      else expect((await run).report.schemaValidity).toBeLessThan(1); // 400 json_validate_failed is a model failure
    });

    it("a non-TriageFailed error (a code bug) aborts the run instead of reading as model quality", async () => {
      const t: Triager = async () => { throw new TypeError("boom"); };
      await expect(runEval({ split: "dev", triager: t })).rejects.toThrow("boom");
    });

    it("a run where every case hit an infrastructure failure scores nothing and fails the gate", async () => {
      const t: Triager = async () => { throw new TriageFailed("rate_limited"); };
      const r = await runEval({ split: "dev", triager: t });
      expect(r.infraFailureIds).toHaveLength(dev.length);
      expect(r.gate.pass).toBe(false);
    });

    it("the holdout summary reports a count only, never case ids", async () => {
      const hold = loadSplit("holdout");
      const first = hold[0]!;
      const r = await runEval({ split: "holdout", triager: async (i) => { if (i.text === first.input.text) throw new TriageFailed("timeout"); return oracle(hold)(i); } });
      expect(r.summary.infraFailures).toBe(1);
      expect(JSON.stringify(r.summary)).not.toContain(first.id);
    });
  });

  describe("throttling", () => {
    it("sleeps delayMs between calls, not before the first or after the last", async () => {
      const waits: number[] = [];
      await runEval({ split: "dev", triager: oracle(dev), delayMs: 250, sleep: async (ms) => void waits.push(ms) });
      expect(waits).toHaveLength(dev.length - 1);
      expect(new Set(waits)).toEqual(new Set([250]));
    });

    it("does not sleep by default", async () => {
      const waits: number[] = [];
      await runEval({ split: "dev", triager: oracle(dev), sleep: async (ms) => void waits.push(ms) });
      expect(waits).toEqual([]);
    });
  });

  it("the holdout summary has aggregates only, no case ids or text", async () => {
    const hold = loadSplit("holdout");
    const r = await runEval({ split: "holdout", triager: naive });
    const s = JSON.stringify(r.summary);
    for (const c of hold) {
      expect(s).not.toContain(c.id);
      expect(s).not.toContain(c.input.text);
    }
    expect(r.summary).toHaveProperty("binaryF1");
  });
});

describe("usageTotals", () => {
  it("sums tokens and prices them at gpt-oss-20b rates ($0.17 in / $0.36 out per M)", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 1_000_000, latencyMs: 100, truncated: false };
    expect(usageTotals([u, { ...u, inputTokens: 0, outputTokens: 0, latencyMs: 300, truncated: true }])).toEqual({
      calls: 2, inputTokens: 1_000_000, outputTokens: 1_000_000, truncated: 1, avgLatencyMs: 200, estCostUsd: 0.53,
    });
  });
});
