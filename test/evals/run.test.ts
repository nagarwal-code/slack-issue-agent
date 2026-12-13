import { describe, expect, it } from "vitest";
import { loadSplit } from "../../evals/load.js";
import { runEval } from "../../evals/run.js";
import { naive, oracle } from "../../evals/triagers/fakes.js";

const dev = loadSplit("dev");

describe("runEval", () => {
  it("oracle triager scores perfectly and passes the gate", async () => {
    const r = await runEval({ split: "dev", triager: oracle(dev) });
    expect(r.report.binary.f1).toBe(1);
    expect(r.report.project.macroF1).toBe(1);
    expect(r.gate.pass).toBe(true);
  });

  it("naive triager is measurably worse and fails the gate", async () => {
    const r = await runEval({ split: "dev", triager: naive });
    expect(r.report.binary.f1).toBeLessThan(1);
    expect(r.gate.pass).toBe(false);
  });

  it("the dev run never loads the holdout split", async () => {
    const seen: string[] = [];
    await runEval({ split: "dev", triager: oracle(dev), load: (s) => (seen.push(s), loadSplit(s)) });
    expect(seen).toEqual(["dev"]);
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
