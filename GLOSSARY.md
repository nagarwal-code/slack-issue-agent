# Glossary

- **Item**: one Slack message the agent tracks, keyed by `channel_id + message_ts`.
- **Proposal**: the in-thread message where the agent shows the drafted issue and waits for approval.
- **Approver**: a Slack user ID on the allowlist whose ✅ on a proposal authorises issue creation.
- **Registry**: validated config mapping a project key to repo, owner and assignee.
- **Marker**: hidden `<!-- slack-ref:channel:ts -->` comment in the issue body, used to reconcile after ambiguous GitHub outcomes.
- **Exact duplicate**: the same Slack event (`event_id`), the same message (`channel_id + message_ts`), or a reply in a thread that already has an issue. Detected deterministically; the second occurrence is dropped.
- **Fuzzy duplicate**: a new proposal that looks similar to an open GitHub issue. Advisory only ("possibly related to #N"); never suppresses anything.
- **Ambiguous outcome**: a GitHub create call whose result we can't know (timeout, reset, 5xx, crash). Never retried blindly; reconciled via the marker.
- **needs_human**: parked state when existence of an issue can't be established confidently. Resolved by an operator.
- **triage_failed**: terminal state when the model call fails validation or names an unknown registry key. Never retried, never routed to a default repo; a thread note asks a human to look.
- **Sweeper**: single-flight in-process timer (30s tick) that resumes stuck items using `next_attempt_at` and `attempts`, with backoff. After 5 item-caused failures, or 24h since `received`, an item goes to `needs_human`. Outage-type errors don't count toward the 5.
- **expired**: terminal state for a `proposed` item left unapproved for 7 days. A late ✅ is logged and ignored.
- **source_changed**: logged reason when a Slack message is edited after proposal. Text stays frozen.
- **AI summary**: the model-written part of a proposal, shown after the original Slack text and labelled as such.
- **Channel allowlist**: `channels` in validated config. Messages from any other channel are dropped before any write (`channel_not_allowed`).
- **Catch-up**: on startup, `conversations.history` from the last stored `message_ts`, fed through the normal persist-then-process path. Idempotent via `channel_id + message_ts`.
- **Resolve action**: the only exit from `needs_human`, via `npm run items -- resolve <item>`: `--adopt <n>`, `--confirm-absent` (once per item) or `--drop`. Runs in a CAS with an audit row.
