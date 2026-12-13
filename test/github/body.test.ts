import { describe, expect, it } from "vitest";
import { buildIssueBody, markerFor, parseMarker } from "../../src/github/body.js";

const ref = { channel: "C0123ABCD", ts: "1700000000.000100" };
const build = (original: string, summary = "Login is slow") => buildIssueBody({ ...ref, original, summary });

describe("buildIssueBody", () => {
  it("puts the original Slack text first, then the AI summary, then the marker as the last line", () => {
    const body = build("login is slow today");
    const lines = body.split("\n");
    expect(body.indexOf("login is slow today")).toBeLessThan(body.indexOf("AI summary"));
    expect(body.indexOf("AI summary")).toBeLessThan(body.indexOf("slack-ref"));
    expect(lines.at(-1)).toBe("<!-- slack-ref:C0123ABCD:1700000000.000100 -->");
    expect(lines.at(-1)).toBe(markerFor(ref));
  });

  it("round-trips the marker", () => {
    expect(parseMarker(build("x"))).toEqual(ref);
  });

  it("tolerates CRLF line endings and trailing whitespace (GitHub may normalise the body)", () => {
    expect(parseMarker(build("x").replace(/\n/g, "\r\n") + "\r\n  ")).toEqual(ref);
  });

  it("cannot be spoofed: a marker inside the Slack text or the summary is not the trailer", () => {
    const fake = "<!-- slack-ref:C9999ZZZZ:1999999999.000001 -->";
    expect(parseMarker(build(`hi\n${fake}`))).toEqual(ref);
    expect(parseMarker(build("hi", `ok\n${fake}`))).toEqual(ref);
  });

  it("returns null when there is no trailing marker, or the marker is malformed", () => {
    expect(parseMarker("no marker here")).toBeNull();
    expect(parseMarker("body\n<!-- slack-ref:lower:1.1 -->")).toBeNull();
    expect(parseMarker("<!-- slack-ref:C1:1.1 -->\ntrailing text")).toBeNull();
  });

  it("keeps hostile text inside a code fence it cannot close", () => {
    const body = build("```\n# injected heading\n```\n@octocat look");
    const fence = body.match(/^(`{3,})\n/m)![1]!;
    expect(fence.length).toBeGreaterThan(3); // longer than any backtick run in the text
    expect(body.split("\n").filter((l) => l === fence)).toHaveLength(2); // exactly one open, one close
  });

  it("renders the model summary in its own fence, so #refs, links, html and @mentions are inert", () => {
    const summary = "see acme/other#1 @octocat ![x](https://evil/t.png) <!-- x\n```\nescape attempt";
    const body = build("x", summary);
    const f = "`".repeat(4); // one longer than the summary's longest backtick run
    expect(body).toContain(`\n${f}\n${summary}\n${f}\n`);
    expect(parseMarker(body)).toEqual(ref);
  });

  it("caps the original text so the body stays under GitHub's 65,536 character limit, keeping the marker last", () => {
    const body = build("y".repeat(100_000));
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("[truncated]");
    expect(parseMarker(body)).toEqual(ref);
  });

  it("measures the cap in UTF-16 units (what GitHub counts), so emoji-heavy text still fits", () => {
    const body = build("😀".repeat(50_000));
    expect(body.length).toBeLessThan(65_536);
    expect(body).not.toMatch(/[\ud800-\udbff]\n/); // no half an emoji left at the cut
    expect(parseMarker(body)).toEqual(ref);
  });

  it.each([["original", (n: number) => build("`".repeat(n))], ["summary", (n: number) => build("x", "`".repeat(n))]])(
    "a long run of backticks in the %s cannot blow the body past GitHub's limit", (_where, make) => {
      const body = make(50_000);
      expect(body.length).toBeLessThan(65_536);
      expect(parseMarker(body)).toEqual(ref);
      expect(body.match(/`+/g)!.every((r) => r.length <= 16)).toBe(true); // runs are broken up, so the fence stays short
    });

  it("refuses to build a marker from anything but a Slack channel id and ts", () => {
    expect(() => markerFor({ channel: "C1 --> <b>", ts: "1.1" })).toThrow();
    expect(() => markerFor({ channel: "C1", ts: "not-a-ts" })).toThrow();
  });
});
