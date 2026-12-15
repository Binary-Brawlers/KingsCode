import { describe, expect, it } from "vite-plus/test";
import { spokenParts } from "./botVoice";

describe("spoken bot replies", () => {
  it("speaks the first sentence in brief mode and skips code and URLs", () => {
    const reply = "**Done**. See [results](https://example.com).\n```sh\nrm file\n```\nAll clear!";
    expect(spokenParts(reply, true)).toEqual(["Done."]);
    expect(spokenParts(reply, false)).toEqual(["Done.", "See results.", "All clear!"]);
    expect(spokenParts("```js\nhidden", false)).toEqual([]);
  });
  it("breaks long prose into bounded utterances without losing words", () => {
    const text = "word ".repeat(120).trim();
    const parts = spokenParts(text, false);
    expect(parts.every((part) => part.length <= 240)).toBe(true);
    expect(parts.join(" ")).toBe(text);
  });
});
