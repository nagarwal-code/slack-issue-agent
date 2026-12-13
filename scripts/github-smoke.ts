// Live smoke test: creates ONE issue in a registry repo, lists it back and matches the marker.
// Deliberate, documented exception to the CLAUDE.md rule that create-issue is called only from the
// approved -> issue_creating CAS path: manual, token-gated, one issue, approved in the step 4 plan. Remove or
// reroute it through the state machine once step 5 exists.
// Run only deliberately: `GITHUB_TOKEN=... npm run github:smoke -- [projectKey]`. Never run by tests or CI.
import { fileURLToPath } from "node:url";
import { buildIssueBody, createGitHub } from "../src/github/index.js";
import { loadRegistry } from "../src/registry.js";

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.error("GITHUB_TOKEN is not set: refusing to run.");
  process.exit(2);
}

const registry = loadRegistry(fileURLToPath(new URL("../registry.json", import.meta.url)));
const key = process.argv[2] ?? Object.keys(registry)[0]!;
const project = Object.hasOwn(registry, key) ? registry[key] : undefined; // not inherited names like "constructor"
if (!project) {
  console.error(`unknown project key "${key}"; registry has: ${Object.keys(registry).join(", ")}`);
  process.exit(2);
}

const gh = createGitHub({ token });
const startedAt = new Date(Date.now() - 60_000).toISOString();
const ref = { channel: "C0SMOKE00", ts: `${Math.floor(Date.now() / 1000)}.000001` };

const out = await gh.createIssue({
  owner: project.owner, repo: project.repo, assignee: project.assignee,
  title: "[smoke] github client check (safe to close)",
  body: buildIssueBody({ ...ref, original: "smoke test message", summary: "Created by npm run github:smoke." }),
});
console.log("createIssue:", JSON.stringify(out));

const found = await gh.findByMarker({
  owner: project.owner, repo: project.repo, since: startedAt, ref, // filters by the token's own login
});
console.log("findByMarker:", JSON.stringify(found));
console.log("Close the smoke issue by hand when you are done.");
