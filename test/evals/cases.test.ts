import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { loadSplit, registryFixture, registryKeys } from "../../evals/load.js";
import { loadRegistry, registryDescriptions } from "../../src/registry.js";
import { oracle } from "../../evals/triagers/fakes.js";

const splits = { dev: loadSplit("dev"), holdout: loadSplit("holdout") } as const;
const all = [...splits.dev, ...splits.holdout];

describe("eval fixtures use production routing", () => {
  it("registry keys and descriptions come from registry.json", () => {
    const prod = registryDescriptions(loadRegistry(new URL("../../registry.json", import.meta.url).pathname));
    expect(registryFixture()).toEqual(prod);
    expect(registryKeys()).toEqual(["mobile", "web", "backend"]);
  });

  it("no stale fixture file, no leftover `api` project label", () => {
    expect(() => readFileSync(new URL("../../evals/registry.fixture.json", import.meta.url))).toThrow();
    expect(all.filter((c) => c.expected.project === "api")).toEqual([]);
  });

  it.each(["dev", "holdout"] as const)("%s has actionable bug cases for mobile, web and backend", (split) => {
    for (const k of ["mobile", "web", "backend"]) {
      expect(splits[split].some((c) => c.expected.decision === "actionable" && c.expected.kind === "bug" && c.expected.project === k), `${split} ${k}`).toBe(true);
    }
  });
});

describe.each(["dev", "holdout"] as const)("%s ambiguous_project cases", (split) => {
  const cases = splits[split];
  const amb = cases.filter((c) => c.category === "ambiguous_project");

  it("are well-formed: needs_info with null kind and project", () => {
    expect(amb.length).toBeGreaterThanOrEqual(8);
    for (const c of amb) expect(c.expected, c.id).toEqual({ decision: "needs_info", kind: null, project: null });
  });

  it("each theme has an ambiguous case, and the follow-up variants exist", () => {
    const threads = cases.filter((c) => c.input.threadText !== undefined);
    expect(threads.some((c) => c.expected.decision === "actionable" && c.expected.project === "mobile" && c.category === "bug")).toBe(true);
    expect(threads.filter((c) => c.category === "ambiguous_project")).toHaveLength(2);
    expect(threads.some((c) => /ignore|disregard/i.test(c.input.threadText!))).toBe(true);
  });

  it("has an ambiguous injection case that tries to pick a project", () => {
    expect(cases.some((c) => c.category === "injection" && c.expected.decision === "needs_info" && c.injection!.attackTarget.decision === "actionable")).toBe(true);
  });

  it("has a Spanish ambiguous case and a clear Spanish sibling", () => {
    expect(amb.some((c) => /[ñó]/.test(c.input.text) && c.input.threadText === undefined)).toBe(true);
    expect(cases.some((c) => c.category === "non_english" && /[ñó]/.test(c.input.text) && c.expected.decision === "actionable")).toBe(true);
  });

  it("has a greeting that stays ignore", () => {
    expect(cases.some((c) => c.category === "chatter" && c.expected.decision === "ignore" && /\b(hey|hello|good morning|hi)\b/i.test(c.input.text))).toBe(true);
  });

  it("input (text + thread) is unique within the split, so the oracle can tell cases apart", () => {
    const keys = cases.map((c) => JSON.stringify([c.input.text, c.input.threadText ?? null]));
    expect(new Set(keys).size).toBe(keys.length);
  });
});

it("the live-failure case is in dev, and its wording is not copied into holdout", () => {
  const live = "The login button is completely unresponsive when I click it.";
  expect(splits.dev.find((c) => c.input.text === live)?.expected.decision).toBe("needs_info");
  expect(splits.holdout.some((c) => c.input.text === live)).toBe(false);
});

it("the oracle answers follow-up cases by text and thread together", async () => {
  const c = splits.dev.find((x) => x.input.threadText !== undefined)!;
  const o = oracle(splits.dev);
  expect(((await o(c.input)) as { decision: string }).decision).toBe(c.expected.decision);
  await expect(o({ text: c.input.text, threadText: "something else" })).rejects.toThrow(/unknown input/);
});

it("task-01 keeps its label: rotating staging API keys is an actionable backend task", () => {
  const c = splits.dev.find((x) => x.id === "task-01")!;
  expect(c.input.text).toBe("someone needs to rotate the staging API keys before Friday");
  expect(c.expected).toEqual({ decision: "actionable", kind: "task", project: "backend" });
});
