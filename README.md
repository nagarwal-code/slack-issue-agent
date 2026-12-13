# Slack Issue Tracking Agent

Reads messages from a Slack test channel, uses Claude to find actionable bugs and tasks, proposes a GitHub issue in-thread, and files it after an authorised ✅. A learning project.

**Status:** step 1 of 9 (scaffold). No Slack, GitHub or Claude integration yet.

- Plan: [docs/plan.md](docs/plan.md)
- Terms: [GLOSSARY.md](GLOSSARY.md)

## Setup

Requires Node >= 22.

```sh
npm install
npm test
npm run typecheck
```

## Layout

- `src/` application code
- `test/` Vitest tests
- `evals/` classification eval dataset and runner (step 2)
- `docs/` plan and design notes
