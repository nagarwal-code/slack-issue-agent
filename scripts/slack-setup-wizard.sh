#!/usr/bin/env bash
# Interactive setup for the Slack side. Run it yourself: ./scripts/slack-setup-wizard.sh
# It asks for the two Slack tokens with echo OFF, writes them to .env (mode 600), and writes config.json.
# Nothing is printed back, and tokens are passed to the editor through the environment, never through argv.
set -euo pipefail
umask 077 # every file this script writes is owner-only
cd "$(dirname "$0")/.."

say() { printf '\n%s\n' "$*"; }
secret() { # secret VAR "prompt" prefix
  local v
  while :; do
    read -r -s -p "$2: " v; echo
    [[ "$v" == "$3"* && ${#v} -gt 12 ]] && break
    echo "That doesn't look like a token starting with $3. Try again."
  done
  printf -v "$1" '%s' "$v"
}

say "1. Create the app: https://api.slack.com/apps -> Create New App -> From a manifest, paste slack-app-manifest.yaml."
say "2. Basic Information -> App-Level Tokens -> Generate Token with the scope connections:write. That is the xapp- token."
say "3. Install App -> Install to Workspace. OAuth & Permissions -> Bot User OAuth Token is the xoxb- token."
say "4. In your test channel run /invite @Issue Agent."
read -r -p "Press Enter when done..." _

secret BOT "Paste the xoxb- bot token (hidden)" "xoxb-"
secret APP "Paste the xapp- app token (hidden)" "xapp-"

[ -f .env ] || cp .env.example .env
touch .env && chmod 600 .env
# Replace the two lines if present, append them if the file did not have them.
BOT="$BOT" APP="$APP" awk '
  BEGIN { b = ENVIRON["BOT"]; a = ENVIRON["APP"] }
  /^SLACK_BOT_TOKEN=/ { print "SLACK_BOT_TOKEN=" b; sb = 1; next }
  /^SLACK_APP_TOKEN=/ { print "SLACK_APP_TOKEN=" a; sa = 1; next }
  { print }
  END { if (!sb) print "SLACK_BOT_TOKEN=" b; if (!sa) print "SLACK_APP_TOKEN=" a }
' .env > .env.tmp
mv .env.tmp .env
unset BOT APP

say "5. Channel ID: in Slack, right-click the channel -> View channel details -> the ID is at the bottom (starts with C)."
read -r -p "Channel ID: " CH
say "6. Your member ID: your profile -> ... -> Copy member ID (starts with U). Add more approvers by editing config.json."
read -r -p "Approver member ID: " US
[[ "$CH" =~ ^[CG][A-Z0-9]{8,}$ ]] || { echo "Not a channel ID." >&2; exit 1; }
[[ "$US" =~ ^[UW][A-Z0-9]{8,}$ ]] || { echo "Not a member ID." >&2; exit 1; }
[ -f config.json ] && cp config.json config.json.bak && echo "Existing config.json saved as config.json.bak"
printf '{\n  "channels": ["%s"],\n  "approvers": ["%s"]\n}\n' "$CH" "$US" > config.json

say "Done. .env and config.json are gitignored. Still to set in .env: GITHUB_TOKEN (and GROQ_API_KEY unless it is exported). Then: npm run start"
