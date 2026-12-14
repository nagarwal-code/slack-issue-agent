import { describe, expect, it } from "vitest";
import { parseSettings } from "../../src/slack/settings.js";

// The channel allowlist is the only setting. Who may submit and approve is "any human in those channels" (members.test.ts).
describe("parseSettings (the channel allowlist)", () => {
  it("accepts public and private channel ids", () => {
    expect(parseSettings({ channels: ["C0123456789", "G0123456789"] })).toEqual({ channels: ["C0123456789", "G0123456789"] });
  });
  it.each([
    ["no channels", { channels: [] }],
    ["a channel name instead of an id", { channels: ["#general"] }],
    ["a DM id as a channel", { channels: ["D0123456789"] }],
    ["unknown keys", { channels: ["C0123456789"], extra: 1 }],
  ])("rejects %s", (_n, raw) => {
    expect(() => parseSettings(raw)).toThrow();
  });
});
