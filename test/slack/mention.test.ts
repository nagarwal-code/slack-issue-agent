import { describe, expect, it } from "vitest";
import { addressedToBot, stripBotMention } from "../../src/slack/mention.js";
import { AUTHOR, BOT, OTHER_BOT } from "./fakes.js";

describe("addressedToBot: only when our bot is mentioned and nobody else is", () => {
  it.each([
    [`<@${BOT}> what can you do?`],
    [`hey <@${BOT}>, how does approval work`],
    [`<@${BOT}|slacktestagent> hi`],
    [`<@${BOT}> and again <@${BOT}>`],
  ])("yes: %s", (text) => expect(addressedToBot(text, BOT)).toBe(true));

  it.each([
    ["no mention at all", "what can you do?"],
    ["the bot's name typed as plain text", "hey slacktestagent are you there"],
    ["another person", `<@${BOT}> <@${AUTHOR}> can you both look`],
    ["another bot", `<@${OTHER_BOT}> <@${BOT}> hi`],
    ["someone else only", `<@${AUTHOR}> are you free`],
    ["@channel", `<!channel> <@${BOT}> deploy is down`],
    ["@here", `<@${BOT}> <!here>`],
    ["@everyone", `<!everyone> <@${BOT}>`],
    ["a user group", `<@${BOT}> <!subteam^S123ABC|@oncall>`],
    ["a lookalike id", `<@${BOT}X> hi`],
  ])("no: %s", (_why, text) => expect(addressedToBot(text, BOT)).toBe(false));

  it("a channel link or a URL is not a mention", () => expect(addressedToBot(`<@${BOT}> see <#C0000001A|general> and <https://x.test|x>`, BOT)).toBe(true));
});

describe("stripBotMention", () => {
  it("removes only our mention", () => expect(stripBotMention(`<@${BOT}|bot> what is this?`, BOT)).toBe("what is this?"));
});
