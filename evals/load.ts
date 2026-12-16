import { readFileSync } from "node:fs";
import { EvalCase } from "./schema.js";
import { loadRegistry, registryDescriptions } from "../src/registry.js";

export function parseCases(jsonl: string, registryKeys: string[]): EvalCase[] {
  const seen = new Set<string>();
  const out: EvalCase[] = [];
  jsonl.split("\n").forEach((raw, i) => {
    if (!raw.trim()) return;
    let c: EvalCase;
    try {
      c = EvalCase.parse(JSON.parse(raw));
    } catch (e) {
      throw new Error(`line ${i + 1}: ${(e as Error).message}`, { cause: e });
    }
    if (seen.has(c.id)) throw new Error(`line ${i + 1}: duplicate id ${c.id}`);
    seen.add(c.id);
    if (c.expected.project !== null && !registryKeys.includes(c.expected.project)) {
      throw new Error(`line ${i + 1}: project ${c.expected.project} is not a registry key`);
    }
    out.push(c);
  });
  return out;
}

// Evals run against the production registry, so routing ambiguity (mobile vs web vs backend) is what gets measured.
export const registryFixture = (): Record<string, string> =>
  registryDescriptions(loadRegistry(new URL("../registry.json", import.meta.url).pathname));
export const registryKeys = (): string[] => Object.keys(registryFixture());

export const loadSplit = (split: "dev" | "holdout"): EvalCase[] =>
  parseCases(readFileSync(new URL(`./cases/${split}.jsonl`, import.meta.url), "utf8"), registryKeys());
