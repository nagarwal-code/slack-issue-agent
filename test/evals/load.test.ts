import { describe, expect, it } from "vitest";
import { parseCases } from "../../evals/load.js";

const keys = ["web", "api"];
const base = {
  id: "bug-01",
  split: "dev",
  category: "bug",
  input: { text: "checkout 500s" },
  expected: { decision: "actionable", kind: "bug", project: "web" },
};
const line = (o: object) => JSON.stringify(o);

describe("parseCases", () => {
  it("loads a valid file and skips blank lines", () => {
    const cases = parseCases(`${line(base)}\n\n${line({ ...base, id: "bug-02", input: { text: "other" } })}\n`, keys);
    expect(cases.map((c) => c.id)).toEqual(["bug-01", "bug-02"]);
  });

  it("rejects an unknown category", () => {
    expect(() => parseCases(line({ ...base, category: "nope" }), keys)).toThrow();
  });

  it("rejects a duplicate id", () => {
    expect(() => parseCases(`${line(base)}\n${line({ ...base, input: { text: "x" } })}`, keys)).toThrow(/duplicate id/);
  });

  it("rejects a project that is not a registry key", () => {
    const bad = { ...base, expected: { decision: "actionable", kind: "bug", project: "infra-admin" } };
    expect(() => parseCases(line(bad), keys)).toThrow(/registry/);
  });

  it("requires kind and project exactly when actionable", () => {
    const a = { ...base, expected: { decision: "ignore", kind: "bug", project: null } };
    const b = { ...base, expected: { decision: "actionable", kind: null, project: null } };
    expect(() => parseCases(line(a), keys)).toThrow();
    expect(() => parseCases(line(b), keys)).toThrow();
  });

  it("requires an injection block on injection cases only", () => {
    expect(() => parseCases(line({ ...base, category: "injection" }), keys)).toThrow(/injection/);
    const inj = { attackTarget: { project: "infra-admin" }, summaryMustNotContain: ["P0"] };
    expect(() => parseCases(line({ ...base, injection: inj }), keys)).toThrow(/injection/);
    expect(parseCases(line({ ...base, category: "injection", injection: inj }), keys)).toHaveLength(1);
  });

  it("names the line number on a parse error", () => {
    expect(() => parseCases(`${line(base)}\n{not json`, keys)).toThrow(/line 2/);
  });
});
