import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const good = { GROQ_API_KEY: "gsk_fake", GITHUB_TOKEN: "ghp_fake", SLACK_BOT_TOKEN: "xoxb-fake", SLACK_APP_TOKEN: "xapp-fake", LOG_LEVEL: "info" };

describe("loadConfig", () => {
  it("returns the four secrets when all are present", () => {
    expect(loadConfig(good)).toMatchObject({ groqApiKey: "gsk_fake", githubToken: "ghp_fake", slackBotToken: "xoxb-fake", slackAppToken: "xapp-fake" });
  });

  it("names every missing variable in one error, and each is missing when unset, empty or blank", () => {
    const err = (() => {
      try {
        loadConfig({ GROQ_API_KEY: "", GITHUB_TOKEN: "   ", LOG_LEVEL: "info" });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err).toBeInstanceOf(ConfigError);
    for (const name of ["GROQ_API_KEY", "GITHUB_TOKEN", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]) expect(err!.message).toContain(name);
    expect(err!.message).toContain(".env.example");
  });

  it("names a wrongly-shaped Slack token but never echoes any value", () => {
    const secret = "totally-wrong-SECRETVALUE";
    let msg = "";
    try {
      loadConfig({ ...good, SLACK_BOT_TOKEN: secret, SLACK_APP_TOKEN: "xoxb-swapped" });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("SLACK_BOT_TOKEN");
    expect(msg).toContain("xoxb-");
    expect(msg).toContain("SLACK_APP_TOKEN");
    expect(msg).toContain("xapp-");
    expect(msg).not.toContain(secret);
    expect(msg).not.toContain("swapped");
  });

  it("an error for one missing variable does not leak the others' values", () => {
    let msg = "";
    try {
      loadConfig({ ...good, GITHUB_TOKEN: undefined });
    } catch (e) {
      msg = (e as Error).message;
    }
    for (const v of Object.values(good)) expect(msg).not.toContain(v);
  });
});
