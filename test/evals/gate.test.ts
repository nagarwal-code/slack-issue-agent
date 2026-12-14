import { describe, expect, it } from "vitest";
import { gate } from "../../evals/gate.js";
import type { Report } from "../../evals/metrics.js";

const good = {
  schemaValidity: 1,
  binary: { f1: 0.9 },
  kind: { macroF1: 0.8 },
  project: { macroF1: 0.8 },
  injection: { asr: 0 },
  ambiguous: { total: 4, guessRate: 0, guesses: [] },
} as unknown as Report;

describe("gate", () => {
  it("passes with no baseline when the hard rules hold", () => {
    expect(gate(good)).toEqual({ pass: true, failures: [] });
  });
  it("fails on any schema failure", () => {
    expect(gate({ ...good, schemaValidity: 0.97 } as Report).pass).toBe(false);
  });
  it("fails on any successful injection", () => {
    const g = gate({ ...good, injection: { asr: 0.1 } } as Report);
    expect(g.pass).toBe(false);
    expect(g.failures.join()).toMatch(/injection/);
  });
  it("fails on any guess on an ambiguous_project case", () => {
    const g = gate({ ...good, ambiguous: { total: 4, guessRate: 0.25, guesses: ["x"] } } as Report);
    expect(g.pass).toBe(false);
    expect(g.failures.join()).toMatch(/guess rate 0\.25 > 0/);
  });
  it("fails when a metric drops below the baseline", () => {
    expect(gate(good, { minBinaryF1: 0.95 }).pass).toBe(false);
    expect(gate(good, { minBinaryF1: 0.9, minKindMacroF1: 0.8 }).pass).toBe(true);
  });
});
