import { describe, expect, it } from "vite-plus/test";

import { editSoul, soulBody, writeSoul } from "./knightSoul.logic";

const BODY = "## How I work\n- Look first.\n\n## Rules\n- Ask before deleting.";
const SOUL = writeSoul("Rowan", "Review pull requests.", BODY);
const BEFORE = { name: "Rowan", purpose: "Review pull requests." };

describe("the instructions file", () => {
  it("shows only how they work, and writes the same file back", () => {
    expect(soulBody(SOUL).trim()).toBe(BODY);
    expect(editSoul(SOUL, BEFORE, { ...BEFORE, body: soulBody(SOUL) })).toBe(SOUL);
  });

  it("follows a new name and job", () => {
    const after = editSoul(SOUL, BEFORE, { name: "Wren", purpose: "Write docs.", body: BODY });
    expect(after).toBe(writeSoul("Wren", "Write docs.", BODY));
  });

  it("leaves a job that was written by hand", () => {
    const own = writeSoul("Rowan", "A longer job, in my own words.", BODY);
    expect(editSoul(own, BEFORE, { ...BEFORE, purpose: "New card text.", body: BODY })).toBe(own);
    expect(editSoul(own, BEFORE, { ...BEFORE, body: "## Rules\n- Be kind." })).toContain(
      "A longer job, in my own words.",
    );
  });

  it("keeps a file that opens some other way whole", () => {
    const own = "You are a pirate.\n\n## Purpose\nPlunder.\n";
    expect(soulBody(own)).toBe(own);
    expect(editSoul(own, BEFORE, { ...BEFORE, name: "Wren", body: own })).toBe(own);
  });

  it("gives plain lines a heading, so they do not become part of the job", () => {
    const soul = writeSoul("Rowan", "Review.", "Be brief.");
    expect(soulBody(soul).trim()).toBe("## How I work\nBe brief.");
  });
});
