import { describe, expect, it } from "vitest";
import { loadRegistry, registryDescriptions } from "../src/registry.js";

describe("checked-in registry.json", () => {
  it("parses, and exposes only key -> description to the triager", () => {
    const r = loadRegistry(new URL("../registry.json", import.meta.url).pathname);
    expect(Object.keys(registryDescriptions(r)).sort()).toEqual(Object.keys(r).sort());
    for (const d of Object.values(registryDescriptions(r))) expect(typeof d).toBe("string");
  });

  it.each([
    ["mobile", "saksham-ancilar", "shopsy-mobile"],
    ["web", "saksham-ancilar", "shopsy-web"],
    ["backend", "saksham-ancilar", "shopsy-backend"],
  ])("%s maps to %s/%s and is assigned to nagarwal-code", (key, owner, repo) => {
    const r = loadRegistry(new URL("../registry.json", import.meta.url).pathname);
    expect(r[key]).toMatchObject({ owner, repo, assignee: "nagarwal-code" });
  });

  it("has exactly the three project keys and no others", () => {
    const r = loadRegistry(new URL("../registry.json", import.meta.url).pathname);
    expect(Object.keys(r).sort()).toEqual(["backend", "mobile", "web"]);
  });
});
