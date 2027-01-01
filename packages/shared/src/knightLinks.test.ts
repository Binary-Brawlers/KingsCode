import { describe, expect, it } from "vite-plus/test";
import { parseKnightLinkHref } from "./knightLinks.ts";

describe("Knight links", () => {
  const base = "kingscode-knight://A_b-42";
  it("keeps the id and optional navigation targets", () => {
    expect(parseKnightLinkHref(base)).toEqual({ botId: "A_b-42" });
    for (const tab of ["overview", "chat", "setup"]) {
      expect(parseKnightLinkHref(base + "?tab=" + tab + "&section=profile")).toEqual({
        botId: "A_b-42",
        tab,
        section: "profile",
      });
    }
    expect(parseKnightLinkHref(base + "?section=look-2")).toEqual({
      botId: "A_b-42",
      section: "look-2",
    });
  });
  it.each([
    "https://example.com",
    "kingscode-knight://",
    "kingscode-knight://" + "a".repeat(129),
    ...[
      "/",
      "/../other",
      ".com",
      ":42",
      "@evil",
      "%2f",
      "\\evil",
      "#profile",
      "\n",
      "?tab=admin",
      "?tab=chat&tab=setup",
      "?section=../profile",
      "?section=%2e%2e",
      "?section=Profile",
      "?section=" + "a".repeat(65),
      "?next=evil",
    ].map((suffix) => base + suffix),
  ])("rejects %s", (href) => expect(parseKnightLinkHref(href)).toBeNull());
});
