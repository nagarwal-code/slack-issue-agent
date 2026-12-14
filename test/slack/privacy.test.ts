import { describe, expect, it } from "vitest";
import { assertPrivateChannels } from "../../src/slack/privacy.js";
import { fakeSlack } from "./fakes.js";

const slackError = (code: string) => Object.assign(new Error(`An API error occurred: ${code}`), { data: { error: code } });

describe("assertPrivateChannels: startup refuses anything that is not a verified private channel", () => {
  it("accepts private channels, asking Slack once per channel", async () => {
    const slack = fakeSlack();
    const asked: string[] = [];
    const real = slack.isPrivateChannel;
    slack.isPrivateChannel = async (c) => (asked.push(c), real(c));
    await expect(assertPrivateChannels(slack, ["G0000001A", "C0000002B"])).resolves.toBeUndefined();
    expect(asked).toEqual(["G0000001A", "C0000002B"]);
  });

  it("fails with a clear error naming the public channel, and says what to do", async () => {
    const slack = fakeSlack({ publicChannels: ["C0000002B"] });
    const err = await assertPrivateChannels(slack, ["G0000001A", "C0000002B"]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("C0000002B");
    expect((err as Error).message).toMatch(/public/i);
    expect((err as Error).message).not.toContain("G0000001A"); // the private one is fine
    expect((err as Error).message).toMatch(/private channels only|make it private|remove it from config\.json/i);
  });

  it("reports every problem at once, not just the first", async () => {
    const slack = fakeSlack({ publicChannels: ["C0000002B", "C0000003C"] });
    const err = (await assertPrivateChannels(slack, ["C0000002B", "C0000003C"]).catch((e: Error) => e)) as Error;
    expect(err.message).toContain("C0000002B");
    expect(err.message).toContain("C0000003C");
  });

  it.each([
    ["missing_scope", "groups:read"],
    ["channel_not_found", "invite"],
    ["invalid_auth", "token"],
  ])("a Slack %s error fails startup and the message points at the fix (%s)", async (code, hint) => {
    const slack = fakeSlack({ channelError: slackError(code) });
    const err = (await assertPrivateChannels(slack, ["C0000002B"]).catch((e: Error) => e)) as Error;
    expect(err.message).toContain("C0000002B");
    expect(err.message.toLowerCase()).toContain(hint);
  });

  it("any other failure (timeout, 5xx, rate limit) fails closed: an unverified channel is never accepted", async () => {
    const slack = fakeSlack({ channelError: new Error("timeout") });
    const err = (await assertPrivateChannels(slack, ["C0000002B"]).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/could not verify/i);
    expect(err.message).toContain("C0000002B");
  });

  it("an empty channel list is refused rather than passing vacuously", async () => {
    await expect(assertPrivateChannels(fakeSlack(), [])).rejects.toThrow(/no channels/i);
  });
});
