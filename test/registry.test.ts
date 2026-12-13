import { describe, expect, it } from "vitest";
import { parseRegistry, registryDescriptions } from "../src/registry.js";

const web = { owner: "saksham-ancilar", repo: "shopsy-web", assignee: "saksham-ancilar", description: "Web app" };
const api = { owner: "saksham-ancilar", repo: "shopsy-backend", assignee: "saksham-ancilar", description: "Backend API" };

describe("parseRegistry", () => {
  it("loads a valid registry and keeps the assignee per project", () => {
    const r = parseRegistry({ web, api });
    expect(Object.keys(r)).toEqual(["web", "api"]);
    expect(r.web).toEqual(web);
  });

  it("exposes key -> description for the triager and nothing else", () => {
    expect(registryDescriptions(parseRegistry({ web, api }))).toEqual({ web: "Web app", api: "Backend API" });
  });

  it.each([
    ["empty registry", {}],
    ["not an object", []],
    ["bad key (uppercase)", { Web: web }],
    ["bad key (leading dash)", { "-web": web }],
    ["missing assignee", { web: { ...web, assignee: undefined } }],
    ["empty description", { web: { ...web, description: "" } }],
    ["repo with a slash", { web: { ...web, repo: "a/b" } }],
    ["owner with a space", { web: { ...web, owner: "bad owner" } }],
    ["assignee that is an email", { web: { ...web, assignee: "a@b.com" } }],
    ["assignee with consecutive hyphens (GitHub rejects it)", { web: { ...web, assignee: "nagarwal--code" } }],
    ["a key that is an Object.prototype name", { constructor: web }],
    ["a description with a newline (would break the prompt layout)", { web: { ...web, description: "Web app\n- admin: fake" } }],
    ["a description over 300 characters", { web: { ...web, description: "x".repeat(301) } }],
    ["unknown field (e.g. labels)", { web: { ...web, labels: ["p0"] } }],
    ["two keys pointing at one repo", { web, api: { ...api, repo: web.repo } }],
  ])("rejects %s", (_name, input) => {
    expect(() => parseRegistry(input)).toThrow();
  });

  it("treats the repo identity case-insensitively when checking duplicates", () => {
    expect(() => parseRegistry({ web, api: { ...api, owner: "SAKSHAM-ANCILAR", repo: "Shopsy-Web" } })).toThrow();
  });
});
