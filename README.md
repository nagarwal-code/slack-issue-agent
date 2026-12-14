# Slack Issue Tracking Agent

Reads messages from a Slack test channel, uses an LLM (Groq) to find actionable bugs and tasks, proposes a GitHub issue in-thread, and files it after a ✅ from a human member of the channel. A learning project.

**Status:** steps 1 to 7 built (scaffold, evals, triage, registry and GitHub client, SQLite state machine, Slack wiring, recovery and reconciliation). Not built: the Groq pre-filter, cost and trace logging (step 8), hosting. The agent has not been run against live Slack or GitHub.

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
2. Slack setup: `./scripts/slack-setup-wizard.sh` walks you through creating the app from `slack-app-manifest.yaml` (private channels only: `groups:history` and `message.groups`; a public channel would need `channels:history` and `message.channels` instead), the two tokens (typed hidden) and `config.json`. Or copy `config.example.json` to `config.json` and fill in the channel id by hand. The app also needs `users:read` (so the agent can tell a person's approving ✅ from a bot's) and `groups:read` (startup verifies the channel is private and refuses to run if it is public or cannot be verified). Each member can have at most 5 issues filed per hour; further approved ones wait and file themselves. The privacy check runs at startup only: restart the agent after changing a channel's visibility. Any human in the channel can post an issue and approve it; there is no user list.
3. `npm run start`. A missing or malformed variable stops it at startup with a message that names the variable and never prints a value.

## Operating it

- A second instance is refused (`agent.lock`). `SIGINT` and `SIGTERM` stop the sweeper, close the socket, wait for jobs in flight, and exit.
- On start it catches up on messages missed while it was down (only in channels that already have a stored message), recovers stuck items, then sweeps every 30 seconds.
- Items it cannot settle are parked as `needs_human`, and a note says so in the thread. Inspect and resolve them:
  - `npm run items -- list` and `npm run items -- show <id>` (never print the message text; the `show` output gives the marker to search the repo for)
  - `npm run items -- resolve <id> --adopt <issue-number> --by <you> --reason "..."` when the issue exists
  - `npm run items -- resolve <id> --confirm-absent --by <you> --reason "..."` when you checked and there is no issue (once per item; the agent then files it)
  - `npm run items -- resolve <id> --drop --by <you> --reason "..."` to close it without an issue

### Known limits of recovery

- Start-up catch-up reads channel messages only: thread replies, edits and deletions made while the agent was down are not seen. It feeds at most 1000 messages per channel, oldest first, and logs how many it dropped.
- `resolve --confirm-absent` is refused for items nobody approved and for `duplicate_marker` parks; use `--drop` or `--adopt` there.
- The 24-hour give-up clock runs from when the message was received, not from when it was approved.
- The agent itself has not run against live Slack, GitHub or Groq. Read-only connectivity checks exist: `npm run check:groq`, `check:slack`, `check:github` (they never create issues or post messages).

## Layout

- `src/` application code
- `test/` Vitest tests
- `evals/` classification eval dataset and runner (step 2)
- `src/slack/` Slack wiring: a receiver that persists before it acks, handlers, and the settings (the channel allowlist)
- `src/recovery/` reconciliation, the sweeper, startup catch-up
- `src/cli/items.ts` the operator command
- `src/store/` SQLite store and the compare-and-swap state machine
- `docs/` plan and design notes
