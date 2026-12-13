import { describe, expect, it } from "vitest";
import { parseSettings } from "../../src/slack/settings.js";

describe("parseSettings (the channel allowlist and approver list)", () => {
  it("accepts channel and user ids", () => {
    expect(parseSettings({ channels: ["C0123456789"], approvers: ["U0123456789", "W0123456789"] })).toEqual({
      channels: ["C0123456789"], approvers: ["U0123456789", "W0123456789"],
    });
  });
  it.each([
    ["no channels", { channels: [], approvers: ["U0123456789"] }],
    ["no approvers", { channels: ["C0123456789"], approvers: [] }],
    ["a channel name instead of an id", { channels: ["#general"], approvers: ["U0123456789"] }],
    ["a user name instead of an id", { channels: ["C0123456789"], approvers: ["@nimisha"] }],
    ["a DM id as a channel", { channels: ["D0123456789"], approvers: ["U0123456789"] }],
    ["unknown keys", { channels: ["C0123456789"], approvers: ["U0123456789"], extra: 1 }],
  ])("rejects %s", (_n, raw) => {
    expect(() => parseSettings(raw)).toThrow();
  });
});
