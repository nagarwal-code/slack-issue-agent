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
say "4. In your PRIVATE test channel run /invite @<the bot's username>. The display name is slack-test-agent, but the username Slack assigns can differ (npm run check:slack prints it). If you change scopes later, reinstall the app and paste the new xoxb- token."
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
[[ "$CH" =~ ^[CG][A-Z0-9]{8,}$ ]] || { echo "Not a channel ID." >&2; exit 1; }
say "Any human in that channel can post an issue and approve it with a checkmark: there is no user list to fill in."
[ -f config.json ] && cp config.json config.json.bak && echo "Existing config.json saved as config.json.bak"
printf '{\n  "channels": ["%s"]\n}\n' "$CH" > config.json

say "Done. .env and config.json are gitignored. Still to set in .env: GITHUB_TOKEN (and GROQ_API_KEY unless it is exported). Then: npm run start"
