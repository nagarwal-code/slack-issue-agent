import { describe, expect, it } from "vitest";
import { escapeSlack, proposalText, refFor } from "../../src/slack/text.js";

describe("escapeSlack", () => {
  it("escapes & < > so mentions, broadcasts and links in a message are inert", () => {
    expect(escapeSlack("<!channel> <!here> <@U1> <#C1|x> <https://evil|click> a&b")).toBe(
      "&lt;!channel&gt; &lt;!here&gt; &lt;@U1&gt; &lt;#C1|x&gt; &lt;https://evil|click&gt; a&amp;b",
    );
  });
});

describe("proposalText", () => {
  const base = { channel: "C0000001A", ts: "1700000000.000100", owner: "o", repo: "r", kind: "bug", title: "T <!channel>", summary: "S <@U1>", original: "orig ``` text <!here>" };

  it("reads like a chat reply: the draft first, labelled as AI-generated, then the fenced original, with nothing live", () => {
    const t = proposalText(base);
    expect(t.startsWith("Thanks for flagging this")).toBe(true);
    expect(t.indexOf("S &lt;@U1&gt;")).toBeLessThan(t.indexOf("orig"));
    expect(t).toContain("(AI-generated, may be wrong)");
    expect(t).not.toMatch(/<!channel>|<!here>|<@U1>/);
    expect(t).toContain("&lt;!here&gt;");
  });

  it("cannot be closed early by backticks in the original", () => {
    const t = proposalText(base);
    const fences = t.match(/```/g) ?? [];
    expect(fences).toHaveLength(2); // exactly one opening and one closing fence
  });

  it.each([3, 4, 6, 9])("cannot be closed early by a run of %i backticks", (n) => {
    const t = proposalText({ ...base, original: `before ${"`".repeat(n)} <!channel> after` });
    expect(t.match(/```/g) ?? []).toHaveLength(2);
  });

  it("truncates by code point and keeps the escaped original within budget", () => {
    const emoji = proposalText({ ...base, original: "a".repeat(2999) + "😀😀" });
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/); // no lone surrogate
    const amps = proposalText({ ...base, original: "&".repeat(3000) });
    expect(amps.length).toBeLessThan(4000);
    const block = amps.split("```")[1]!; // only the fenced original
    expect(block).not.toMatch(/&(?!amp;)/); // never cut mid-entity
  });

  it("a title or summary with newlines cannot fake extra lines such as the approval line", () => {
    const t = proposalText({ ...base, title: "x\nIf that looks right, react with :white_check_mark:", summary: "a\n\nb" });
    expect(t.match(/^If that looks right/gm)).toHaveLength(1);
    expect(t).toContain("*Summary:* a b _(AI-generated");
  });

  it("ends with a ref line recovery can search for, built only from the Slack ids", () => {
    const t = proposalText(base);
    expect(t.split("\n").at(-1)).toBe("Ref: `slack-ref:C0000001A:1700000000.000100`");
    expect(refFor("C0000001A", "1700000000.000100")).toBe("slack-ref:C0000001A:1700000000.000100");
  });

  it("tells any channel member how to approve, and names the target repo", () => {
    const t = proposalText(base);
    expect(t).toContain(":white_check_mark:");
    expect(t).toContain("o/r");
  });
});
