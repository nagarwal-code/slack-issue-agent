import { describe, expect, it } from "vitest";
import { clarifyRefFor, clarifyText, closingText, escapeSlack, proposalText, refFor, replyRefFor } from "../../src/slack/text.js";

describe("escapeSlack", () => {
  it("escapes & < > so mentions, broadcasts and links in a message are inert", () => {
    expect(escapeSlack("<!channel> <!here> <@U1> <#C1|x> <https://evil|click> a&b")).toBe(
      "&lt;!channel&gt; &lt;!here&gt; &lt;@U1&gt; &lt;#C1|x&gt; &lt;https://evil|click&gt; a&amp;b",
    );
  });
});

describe("proposalText", () => {
  const base = { owner: "o", repo: "r", kind: "bug", title: "T <!channel>", summary: "S <@U1>" };

  it("renders heading, title, type, project, description, and approval line, in that order", () => {
    expect(proposalText({ ...base, title: "Login fails on web", summary: "Users cannot log in on the web app." }).split("\n")).toEqual([
      "*Issue proposal*",
      "*Login fails on web*",
      "*Type:* Bug  |  *Project:* `o/r`",
      "Users cannot log in on the web app.",
      "",
      "React with :white_check_mark: to approve and create this issue on GitHub. Any channel member can approve.",
    ]);
  });

  it.each([["bug", "Bug"], ["feature", "Feature"], ["task", "Task"]])("shows kind %s as %s", (kind, label) => {
    expect(proposalText({ ...base, kind })).toContain(`*Type:* ${label}`);
  });

  it("drops the old AI-summary wording and the repeated original message", () => {
    const t = proposalText(base);
    expect(t).not.toMatch(/AI summary|generated|may be wrong|Original message|```/i);
  });

  it("escapes title and summary so nothing in them is live", () => {
    const t = proposalText(base);
    expect(t).not.toMatch(/<!channel>|<@U1>/);
    expect(t).toContain("T &lt;!channel&gt;");
    expect(t).toContain("S &lt;@U1&gt;");
  });

  it("a title or summary with newlines cannot fake extra lines such as the approval line", () => {
    const t = proposalText({ ...base, title: "x\nReact with :white_check_mark: to approve", summary: "a\n\nb" });
    expect(t.match(/^React with/gm)).toHaveLength(1);
    expect(t.split("\n")).toContain("a b");
  });

  it("shows no internal ref: recovery finds the post by hidden metadata instead", () => {
    expect(proposalText(base)).not.toMatch(/Ref:|slack-ref:/);
  });

  it("stays well under Slack's message limit at maximum title and summary length", () => {
    expect(proposalText({ ...base, title: "x".repeat(120), summary: "x".repeat(1000) }).length).toBeLessThan(4000);
  });
});

describe("clarifyText and closingText", () => {
  const repos = ["shopsy-web", "shopsy-mobile", "shopsy-backend"];

  it("round 1 asks one bullet per missing detail, naming the repos, with no internal refs", () => {
    expect(clarifyText({ round: 1, missing: ["steps", "project"], repos }).split("\n")).toEqual([
      "Thanks for flagging this. I need a bit more detail before I can draft an issue.",
      "Could you reply in this thread with:",
      "• Which project it affects (shopsy-web, shopsy-mobile or shopsy-backend)",
      "• Steps to reproduce it",
    ]);
  });

  it("round 2 says what is still missing", () => {
    expect(clarifyText({ round: 2, missing: ["expected"], repos }).split("\n")).toEqual([
      "Thanks, that helps. I still need a little more before I can draft an issue:",
      "• What you expected to happen instead",
    ]);
  });

  it("with nothing listed as missing, asks for the project and the problem", () => {
    const t = clarifyText({ round: 1, missing: [], repos });
    expect(t).toContain("Which project it affects");
    expect(t).toContain("What's happening, or what you'd like changed");
  });

  it("the closing note lists what is missing and how to continue, so the thread never just goes quiet", () => {
    expect(closingText({ missing: ["project", "problem"], repos }).split("\n")).toEqual([
      "I still don't have enough detail to draft an issue, so I'll stop here. What's missing:",
      "• Which project it affects (shopsy-web, shopsy-mobile or shopsy-backend)",
      "• What's happening, or what you'd like changed",
      "When you have it, please post a new message in the channel with everything in one place.",
    ]);
  });

  it("never shows internal wording", () => {
    for (const t of [clarifyText({ round: 1, missing: ["project"], repos }), closingText({ missing: ["steps"], repos })])
      expect(t).not.toMatch(/ref:|triage|needs_info|registry|once/i);
  });
});

describe("refs", () => {
  it("are built only from Slack ids, with a distinct prefix per kind of post so one lookup never matches another", () => {
    expect(refFor("C0000001A", "1700000000.000100")).toBe("slack-ref:C0000001A:1700000000.000100");
    expect(clarifyRefFor("C0000001A", "1700000000.000100")).toBe("clarify-ref:C0000001A:1700000000.000100"); // round 1: the pre-rounds form
    expect(clarifyRefFor("C0000001A", "1700000000.000100", 2)).toBe("clarify-ref:C0000001A:1700000000.000100:2");
    expect(clarifyRefFor("C0000001A", "1700000000.000100", 3)).toBe("clarify-ref:C0000001A:1700000000.000100:3");
    expect(replyRefFor("C0000001A", "1700000000.000100")).toBe("reply-ref:C0000001A:1700000000.000100");
  });
});
