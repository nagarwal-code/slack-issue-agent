# Slack Issue Tracking Agent

Reads messages from a Slack test channel, uses an LLM (Groq) to find actionable bugs and tasks, proposes a GitHub issue in-thread, and files it after an authorised ✅. A learning project.

**Status:** steps 1 to 6 built (scaffold, evals, triage, registry and GitHub client, SQLite state machine, Slack wiring). Failure recovery, reconciliation and the startup catch-up (step 7) are not built yet. The agent has not been run against live Slack or GitHub.

- Plan: [docs/plan.md](docs/plan.md)
- Terms: [GLOSSARY.md](GLOSSARY.md)

## Setup

Requires Node >= 22.13 (built-in `node:sqlite` and `--env-file-if-exists`).

```sh
npm install
npm test
npm run typecheck
```

## Running it

1. `cp .env.example .env` and fill in the values, or export them in your shell (exported values win over the file). `.env` is gitignored.
   - `GROQ_API_KEY`, `GITHUB_TOKEN` (fine-grained PAT, Issues read/write on the registry repos), `SLACK_BOT_TOKEN` (`xoxb-`), `SLACK_APP_TOKEN` (`xapp-`), optional `LOG_LEVEL`.
2. Slack setup: `./scripts/slack-setup-wizard.sh` walks you through creating the app from `slack-app-manifest.yaml`, the two tokens (typed hidden) and `config.json`. Or copy `config.example.json` to `config.json` and fill in the channel and approver ids by hand.
3. `npm run start`. A missing or malformed variable stops it at startup with a message that names the variable and never prints a value.

## Layout

- `src/` application code
- `test/` Vitest tests
- `evals/` classification eval dataset and runner (step 2)
- `src/slack/` Slack wiring: a receiver that persists before it acks, handlers, and the settings (allowlist and approvers)
- `src/store/` SQLite store and the compare-and-swap state machine
- `docs/` plan and design notes
