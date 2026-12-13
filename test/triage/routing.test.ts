import { describe, expect, it } from "vitest";
import { loadRegistry, registryDescriptions } from "../../src/registry.js";
import { buildSystemPrompt, outputJsonSchema } from "../../src/triage/prompt.js";

// Offline guard on routing INPUTS, not on model behaviour: the model routes by the descriptions it is shown,
// so these tests pin that the right text reaches it. Whether it routes correctly needs a live eval run.
const registry = loadRegistry(new URL("../../registry.json", import.meta.url).pathname);
const d = registryDescriptions(registry);
const prompt = buildSystemPrompt(d);

describe("what the triager is shown for routing (real registry.json)", () => {
  it("lists every project key with its description, and offers exactly those keys as the output enum", () => {
    for (const [k, desc] of Object.entries(d)) expect(prompt).toContain(`- ${k}: ${desc}`);
    const project = (outputJsonSchema(Object.keys(d)).properties as any).project;
    expect([...project.enum].sort()).toEqual(["backend", "mobile", "web", null].sort()); // a set, not file order
  });

  it("never shows owner, repo or assignee to the model", () => {
    for (const p of Object.values(registry)) for (const v of [p.owner, p.repo, p.assignee]) expect(prompt).not.toContain(v);
  });

  it("mobile login: the mobile app is named, and web defers app screens to mobile", () => {
    expect(d.mobile).toMatch(/mobile app/i);
    expect(d.web).toMatch(/mobile/i);
  });

  it("web login: web claims the browser login screen and session", () => {
    expect(d.web).toMatch(/browser/i);
    expect(d.web).toMatch(/login/i);
  });

  it("backend authentication: web sends server-side authentication and tokens to backend", () => {
    expect(d.web).toMatch(/authentication/i);
    expect(d.web).toMatch(/backend/i);
    expect(d.backend).toMatch(/API/);
  });
});
