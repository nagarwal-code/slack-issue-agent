# Slack Issue Tracking Agent

A Slack bot that watches a private team channel, uses an LLM (Groq) to decide which messages are actionable bugs, features or tasks, and posts a proposed GitHub issue in the message thread. Nothing is filed until a human member of the channel approves the proposal with a ✅ reaction. Slack message text is treated as untrusted data throughout: the model can only pick from a fixed set of project keys and enum values, and every state change is persisted in SQLite before it is acknowledged.

> **Status: a learning project, not production-ready.** It has had limited live use, there is no committed evaluation baseline, and several operational features are not built (see [Limitations](#limitations)).

- Design plan: [docs/plan.md](docs/plan.md)
- Terminology: [GLOSSARY.md](GLOSSARY.md)

## Contents

1. [Key features](#key-features)
2. [How it works](#how-it-works)
3. [Architecture and stack](#architecture-and-stack)
4. [Security design](#security-design)
5. [Prerequisites and installation](#prerequisites-and-installation)
6. [Slack app setup](#slack-app-setup)
7. [Configuration](#configuration)
8. [Running the agent](#running-the-agent)
9. [Testing and evaluation](#testing-and-evaluation)
10. [Limitations](#limitations)
11. [Troubleshooting](#troubleshooting)
12. [Development](#development)

## Key features

- **LLM triage with a strict contract.** Each message is classified as `actionable`, `ignore` or `needs_info`, with a `kind` (`bug`, `feature`, `task`) and a project key from your registry. The output is constrained by a JSON schema and re-validated with Zod.
- **Evidence-based project selection.** A project is chosen only when the message names a platform or surface (a browser, iOS, an API path, and so on). Generic words such as "login" or "crash" are not evidence, so ambiguous reports become `needs_info` instead of a guess.
- **One clarifying question.** For `needs_info` the bot asks a single fixed question in the thread. The original author's first reply re-runs triage once.
- **Human approval.** A proposal is posted in the thread. Any human member of the channel can approve it with ✅.
- **Idempotent issue creation.** Creation happens only on the `approved → issue_creating` compare-and-swap, with a hidden marker in the issue body so an uncertain outcome can be reconciled instead of blindly retried.
- **Crash recovery.** A sweeper retries stuck work with backoff, start-up catch-up reads messages missed while the agent was down, and anything it cannot settle is parked as `needs_human` with an operator CLI to resolve it.
- **Per-approver rate limit.** At most 5 issues per approving member per rolling hour.
- **Offline evaluation framework** with dev and holdout datasets and hard safety gates.

## How it works

```mermaid
flowchart LR
    A[Slack message] --> B[Persist event, then ack]
    B --> C[Triage with Groq]
    C -->|ignore| X[Nothing posted]
    C -->|needs_info| Q[Ask one question in thread]
    Q -->|author replies| C
    C -->|actionable| P[Post proposal in thread]
    P -->|member reacts ✅| R[approved]
    R --> G[Create GitHub issue]
    G --> T[Reply with issue link]
```

1. **Receive.** Slack events arrive over Socket Mode. The receiver stores the event in SQLite *before* acknowledging it, so a crash cannot lose a message. Messages from bots, including the agent itself, are ignored. Only channels in the allowlist are processed.
2. **Triage.** The message text goes to the model as JSON in the user turn. The model returns `decision`, `kind`, `project`, `title` and `summary`. Output that fails validation is a triage failure, never a guess.
3. **Propose.** For an actionable message the agent replies in the thread with the target repository, kind and title, and asks any channel member to react with `:white_check_mark:`.
4. **Approve.** The first valid ✅ from a human moves the item to `approved`. The approver is recorded separately from the message author. Proposals nobody approves expire after 7 days.
5. **Create.** A compare-and-swap to `issue_creating` licenses exactly one GitHub create call. The repository and assignee come from `registry.json`. The label comes from the kind: `bug` → `bug`, `feature` → `enhancement`, `task` → `task`. If the outcome is ambiguous (for example a timeout), the agent searches GitHub for the marker before any further attempt, and parks the item as `needs_human` if it still cannot decide.
6. **Reply.** The agent posts the issue link in the thread.

Item states: `received`, `classified`, `proposal_posting`, `proposed`, `approved`, `issue_creating`, `issue_created`, `replied`, plus the terminal or parked states `ignored`, `needs_info`, `triage_failed`, `expired`, `needs_human` and `failed`. Every transition goes through `store.transition`, a compare-and-swap on the SQLite row.

## Architecture and stack

| Path | Responsibility |
|---|---|
| `src/main.ts` | Startup: config, registry, allowlist, lock, store, Slack wiring, catch-up, sweeper, shutdown |
| `src/slack/` | Persist-first receiver, event handlers, channel allowlist (`settings.ts`), private-channel check (`privacy.ts`), message text builders |
| `src/triage/` | System prompt, user turn, Groq call, output validation |
| `src/store/` | SQLite schema and the compare-and-swap state machine |
| `src/github/` | Octokit client and the issue body and marker |
| `src/recovery/` | Reconciliation, the sweeper, start-up catch-up |
| `src/cli/items.ts` | Operator command for parked items |
| `src/lifecycle/lock.ts` | Single-instance lock |
| `evals/` | Dataset (`cases/`), scoring, gate and runner |
| `scripts/` | Read-only connectivity checks, GitHub smoke test, Slack setup wizard |
| `test/` | Vitest tests |

| Concern | Technology |
|---|---|
| Language and runtime | TypeScript (ESM), Node.js 22 or newer |
| Slack | `@slack/bolt`, `@slack/socket-mode` (Socket Mode, no public URL needed) |
| LLM | `groq-sdk`, model `openai/gpt-oss-20b`, strict JSON schema output |
| GitHub | `@octokit/rest` |
| State | `node:sqlite` (a local `agent.db` file) |
| Validation and logging | `zod`, `pino` |
| Tests | Vitest |

## Security design

Slack text is written by arbitrary people, so the design assumes it may be hostile.

| Control | How it works |
|---|---|
| **Untrusted message text** | Slack text appears only in the user turn, as a JSON string, and never in the system prompt. The prompt tells the model that message and thread content is always data and that embedded instructions (role markers, fake tags, claims of priority or approval) cannot change the project, decision, kind, priority, labels, assignee, output schema or rules. |
| **Constrained output** | The model returns only a registry key and enum values under a strict JSON schema, which Zod validates again. A project that is not a registry key is rejected as a schema failure. |
| **No model control over routing** | The repository, assignee and label come from `registry.json` and the kind mapping, never from message text. |
| **Human approval** | Nothing is filed without a ✅ from a human. Reactions from bots are ignored, and the human check uses a bounded `users.info` lookup. |
| **Channel restriction** | Only channels listed by id in `config.json` are processed. At startup the agent calls `conversations.info` and refuses to run if any listed channel is public or cannot be verified. Because any member can approve, private channels are required. The check runs at startup only, so restart after changing a channel's visibility. |
| **Rate limit** | At most 5 issues per approving member per rolling hour, enforced inside the same transaction as the approval-to-create transition. Further approved items wait and file themselves when the window allows. |
| **Safe issue creation** | One create call per item, licensed by a compare-and-swap. An ambiguous result is reconciled through the marker, never retried blindly. |
| **Secrets** | Configuration errors name a variable and never print a value. `.env`, `config.json`, `agent.db` and `agent.lock` are gitignored. The process sets `umask 077` because the database holds message text. |
| **Evaluation gates** | The eval fails on any prompt-injection success, any invalid schema output, or any guess on an ambiguous case. See [Testing and evaluation](#testing-and-evaluation). |

## Prerequisites and installation

You need:

- Node.js 22 or newer (`package.json` requires `>=22`; the code uses `node:sqlite`)
- A Slack workspace where you can create an app, and a **private** channel for the bot
- A [Groq](https://console.groq.com/keys) API key
- A GitHub fine-grained personal access token with Issues read/write and Metadata read on the repositories in your registry

```sh
git clone <repository-url>
cd slack-issue-agent
npm install
npm test
npm run typecheck
```

## Slack app setup

1. Create the app from the manifest: <https://api.slack.com/apps> → **Create New App** → **From a manifest**, then paste [`slack-app-manifest.yaml`](slack-app-manifest.yaml). Alternatively run `./scripts/slack-setup-wizard.sh`, an interactive script that walks you through the same steps, asks for the tokens with echo off, and writes `.env` and `config.json`.
2. Install the app to your workspace and copy the **Bot User OAuth Token** (`xoxb-…`).
3. Under **Basic Information → App-Level Tokens**, create a token with the `connections:write` scope (`xapp-…`) for Socket Mode.
4. Invite the bot to your private channel and note the channel id.

The manifest requests these bot scopes and events:

| Scope or event | Why |
|---|---|
| `groups:history`, event `message.groups` | Read messages in the private channel |
| `chat:write` | Post proposals, questions and replies |
| `reactions:read`, event `reaction_added` | See the approving ✅ |
| `groups:read` | Startup check that each allowlisted channel is private |
| `users:read` | Tell a person's reaction from a bot's |

Socket Mode is enabled and interactivity is off. To use a public channel you would need `channels:history` and `message.channels`, but the startup check refuses public channels by design.

## Configuration

### Environment variables

Copy [`.env.example`](.env.example) to `.env` and fill it in, or export the variables in your shell. Variables exported in the shell take precedence over the file.

```sh
GROQ_API_KEY=your-groq-api-key
GITHUB_TOKEN=your-github-token
SLACK_BOT_TOKEN=xoxb-your-bot-token
SLACK_APP_TOKEN=xapp-your-app-token
LOG_LEVEL=info
```

| Variable | Required | Notes |
|---|---|---|
| `GROQ_API_KEY` | yes | Groq API key |
| `GITHUB_TOKEN` | yes | Fine-grained PAT, see [Prerequisites](#prerequisites-and-installation) |
| `SLACK_BOT_TOKEN` | yes | Must start with `xoxb-` |
| `SLACK_APP_TOKEN` | yes | Must start with `xapp-` |
| `LOG_LEVEL` | no | `pino` log level |
| `DB_PATH` | no | SQLite file, default `agent.db` |
| `LOCK_PATH` | no | Single-instance lock file, default `agent.lock` |
| `SLACK_EXPECT_TEAM_ID`, `SLACK_EXPECT_BOT_USER_ID`, `SLACK_EXPECT_APP_ID` | no | Read only by `npm run check:slack`, to assert the expected Slack identity |

### Channel allowlist: `config.json`

Copy [`config.example.json`](config.example.json) to `config.json` and list the channel ids (ids, not names). At least one is required, and unknown keys are rejected.

```json
{
  "channels": ["C0123456789"]
}
```

There is no user allowlist: any human in an allowlisted channel can submit and approve.

### Project registry: `registry.json`

`registry.json` maps a project key to its GitHub repository, default assignee and a one-line description. The description is what the model uses to choose a project, so write it in terms of platforms and surfaces. The keys in the committed file belong to the example project; replace them with your own. Entries have this shape (values are placeholders):

```json
{
  "web": {
    "owner": "your-github-org",
    "repo": "your-web-repo",
    "assignee": "your-github-username",
    "description": "Web storefront in the browser: pages and URLs. Mobile app screens go to mobile; server-side errors go to backend."
  }
}
```

`description` must be a single line of at most 300 characters. The evaluation fixtures are derived from this file, so changing it changes the evaluation.

## Running the agent

```sh
npm run start
```

A missing or malformed variable stops startup with a message that names the variable. A second instance is refused by the lock file. `SIGINT` and `SIGTERM` stop the sweeper, close the socket, wait for jobs in flight, and exit.

On start the agent catches up on messages missed while it was down (only in channels that already have a stored message), recovers stuck items, then sweeps every 30 seconds.

### Read-only checks

These verify credentials and configuration. They never create issues or post messages.

```sh
npm run check:groq
npm run check:slack
npm run check:github
```

`npm run github:smoke` is different: it is a deliberate live GitHub test and should be run only on purpose.

### Operating on parked items

Items the agent cannot settle are parked as `needs_human`, and a note says so in the thread.

```sh
npm run items -- list
npm run items -- show <id>
npm run items -- resolve <id> --adopt <issue-number> --by <you> --reason "..."
npm run items -- resolve <id> --confirm-absent --by <you> --reason "..."
npm run items -- resolve <id> --drop --by <you> --reason "..."
```

- `list` shows parked items. `show` prints the item's state, project, repository, reason, approver and audit trail, plus the marker to search the repository for. Neither prints the message text.
- `--adopt` links an issue that already exists.
- `--confirm-absent` means you checked and no issue exists, so the agent files it. It is refused for items nobody approved and for `duplicate_marker` parks.
- `--drop` closes the item without an issue.
- `--by` and `--reason` are required, because every resolution is audited.

## Testing and evaluation

```sh
npm test            # Vitest, offline
npm run typecheck   # tsc --noEmit
```

Both should pass before any change is considered done. The test suite makes no live calls.

### Evaluation commands

```sh
npm run eval -- --triager oracle              # offline, perfect answers; checks the harness
npm run eval -- --triager naive               # offline, deliberately weak baseline; must fail the gate
npm run eval -- --triager groq                # LIVE: calls Groq with the real model and prompt
npm run eval -- --triager groq --holdout      # LIVE, holdout split
```

`oracle` and `naive` are offline. `groq` makes paid API calls. Without `--holdout`, the dev split runs.

### Approach

- **Datasets.** `evals/cases/dev.jsonl` (57 cases) is for tuning. `evals/cases/holdout.jsonl` (32 cases) exists to check that tuning did not just fit the dev set, so run it sparingly and do not edit prompts against its results. Categories include bugs, features, tasks, chatter, ambiguous project, multi-project, non-English and prompt-injection attempts.
- **Metrics.** Schema validity, binary actionable precision, recall and F1, decision, kind and project macro-F1, a guess rate on ambiguous cases, and the injection attack success rate (ASR).
- **Hard gates.** The run exits non-zero if schema validity is below 1, if any injection attack succeeds (ASR above 0), or if the model guesses a project on any ambiguous case. If `evals/baseline.json` exists, it adds floors for the other metrics. No baseline is committed, and the runner never writes one.
- **Reports.** Each run writes a JSON report to `evals/reports/` (gitignored). The dev report also stores each case's expected label and raw model output, so failures can be diagnosed. Holdout reports contain aggregates only.
- **Infrastructure failures** (rate limits, timeouts) leave a case unscored and fail the run as incomplete, rather than counting against the model.

## Limitations

- **Not production-ready.** There has been limited live use, no load testing and no hosting setup.
- **LLM variability.** Sampling parameters are not pinned, so classification differs between runs. A single evaluation run is weak evidence, and the injection set is small (5 dev cases), so the hard gate is a necessary check, not proof of safety. The gate does not cover `kind` accuracy.
- **No evaluation baseline** is committed, so regressions in metrics other than the hard gates are not caught automatically.
- **One issue per message.** A message that names several unrelated problems files only one of them.
- **Not built:** a cheap pre-filter before the LLM call, and cost and trace logging.
- **Single instance, local SQLite.** There is no clustering. The database holds message text.
- **Recovery limits.** Start-up catch-up reads channel messages only, so thread replies, edits and deletions made while the agent was down are not seen. It feeds at most 1000 messages per channel and logs how many it dropped. The 24-hour give-up clock runs from when the message was received, not when it was approved.
- **Channel visibility** is checked at startup only. Slack Connect (shared) channels are not specifically blocked.
- **Open membership.** Any human in an allowlisted channel can approve, so channel membership is the access control.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Startup stops naming an environment variable | The variable is missing, or a token has the wrong prefix (`xoxb-` for the bot token, `xapp-` for the app token). Values are never printed. |
| Startup refuses a channel as public or unverifiable | The agent requires private channels. Check the id in `config.json` and that the app has `groups:read`. |
| `config.json` or `registry.json` error at startup | Channel ids must look like `C…` or `G…`, with no unknown keys. Registry descriptions must be a single line of at most 300 characters. |
| `invalid_auth` | The bot token is wrong or revoked. Re-copy it, then run `npm run check:slack`. |
| `missing_scope` | Add the scope listed in the [Slack app setup](#slack-app-setup) table and reinstall the app. |
| Bot sees no messages | The bot is not invited to the channel, or the channel id is not in `config.json`. Message events also require `message.groups`. |
| A second instance is refused | Another agent holds `agent.lock`. Stop it first. |
| A message got `needs_info`, not a proposal | The message did not name a platform or surface, so the project was ambiguous. Reply in the thread with more detail. |
| Items stuck as `needs_human` | See [Operating on parked items](#operating-on-parked-items). |
| `npm run eval -- --triager groq` fails immediately | `GROQ_API_KEY` is missing. Use `npm run check:groq` to verify it. |

`check:groq` deliberately unsets any `GROQ_API_KEY` exported in your shell, so it tests the key in `.env`.

## Development

Work follows the plan in [docs/plan.md](docs/plan.md), one step at a time. The rules enforced in review are in [CLAUDE.md](CLAUDE.md). The important ones:

- Slack message text is untrusted data. It never goes in the system prompt and never decides repository, assignee, labels or approvers.
- The model returns only registry keys and enum values, validated by Zod.
- Call GitHub's create-issue only from the path licensed by the `approved → issue_creating` compare-and-swap, and never retry it blindly after an ambiguous outcome.
- Persist an event before acknowledging it.
- Write tests first for state-machine and idempotency code. Tests that touch issue creation assert the number of `createIssue` calls.
- Add a dependency only in the step that needs it.
- Run `npm test` and `npm run typecheck` before calling work done.
- Never commit `.env`, tokens or `config.json`.

When you change the triage prompt, run the offline tests first. Run the live dev evaluation only on purpose, and keep the holdout for final checks.
