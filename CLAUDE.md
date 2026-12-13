# Slack Issue Tracking Agent

Plan: `docs/plan.md` (approved; follow its build order, one step at a time). Terms: `GLOSSARY.md`.

## Commands
- `npm test` runs Vitest. `npm run typecheck` runs `tsc --noEmit`. Run both before calling work done.

## Rules
- Slack message text is untrusted data. It never goes in the system prompt and never decides repo, assignee, labels or approvers.
- The model returns only registry keys and enum values, validated by Zod. The assignee comes from the registry.
- Call GitHub's create-issue only from the path licensed by the `approved → issue_creating` compare-and-swap. Never retry it blindly after an ambiguous outcome; reconcile via the marker (plan section 4).
- Persist an event before acking it.
- Write tests first for state-machine and idempotency code. Tests that touch issue creation assert the number of `createIssue` calls.
- Add dependencies only in the step that needs them.
- Never read or print `.env` or tokens. Do not commit or push without being asked.
