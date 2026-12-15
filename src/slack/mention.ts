// Every way Slack can notify someone from message text: users and bots (<@U…>, <@W…>), broadcasts, and user groups.
const MENTION = /<(@[UW][A-Z0-9]+|!(?:channel|here|everyone)|!subteam\^[A-Z0-9]+)(?:\|[^>]*)?>/g;

/** True only when our bot is mentioned and nobody else is: a person or another bot in the mix means this is not for us. */
export function addressedToBot(text: string, botUserId: string): boolean {
  const found = [...text.matchAll(MENTION)].map((m) => m[1]);
  return found.length > 0 && found.every((m) => m === `@${botUserId}`);
}

export const stripBotMention = (text: string, botUserId: string): string =>
  text.replaceAll(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, "g"), "").trim();
