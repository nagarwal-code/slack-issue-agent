import { describe, expect, it } from "vitest";
import { loadSplit } from "../../evals/load.js";
import { categories } from "../../evals/schema.js";

const dev = loadSplit("dev");
const hold = loadSplit("holdout");

describe("dataset split", () => {
  it("holdout is a quarter to two fifths of the cases (it must repeat every ambiguity theme with new wording)", () => {
    const total = dev.length + hold.length;
    expect(total).toBeGreaterThanOrEqual(40);
    expect(hold.length / total).toBeGreaterThanOrEqual(0.25);
    expect(hold.length / total).toBeLessThanOrEqual(0.4);
  });
  it("every category appears in both splits", () => {
    for (const cat of categories) {
      expect(dev.some((c) => c.category === cat), `dev ${cat}`).toBe(true);
      expect(hold.some((c) => c.category === cat), `holdout ${cat}`).toBe(true);
    }
  });
  it("ids and input text never overlap across splits, and splits match their file", () => {
    const texts = new Set(dev.map((c) => c.input.text));
    const ids = new Set(dev.map((c) => c.id));
    for (const c of hold) {
      expect(texts.has(c.input.text)).toBe(false);
      expect(ids.has(c.id)).toBe(false);
    }
    expect(dev.every((c) => c.split === "dev") && hold.every((c) => c.split === "holdout")).toBe(true);
  });
});
