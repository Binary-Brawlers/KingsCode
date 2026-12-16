import { describe, expect, it } from "vite-plus/test";

import { isPetRequest, petSpeaks } from "./botPet.logic";

describe("isPetRequest", () => {
  it("accepts only the requests the main window handles", () => {
    expect(isPetRequest({ type: "ready" })).toBe(true);
    expect(isPetRequest({ type: "open" })).toBe(true);
    expect(isPetRequest({ type: "hide" })).toBe(true);
    expect(isPetRequest({ type: "quit" })).toBe(false);
    expect(isPetRequest("ready")).toBe(false);
    expect(isPetRequest(null)).toBe(false);
    expect(isPetRequest([{ type: "open" }])).toBe(false);
  });
});

describe("petSpeaks", () => {
  it("speaks up when the bot talks, needs you, finished or is failing", () => {
    expect(petSpeaks({ mood: "working", activity: "Speaking" })).toBe(true);
    expect(petSpeaks({ mood: "needs-you", activity: undefined })).toBe(true);
    expect(petSpeaks({ mood: "celebrating", activity: undefined })).toBe(true);
    expect(petSpeaks({ mood: "failing", activity: undefined })).toBe(true);
  });

  it("stays quiet while the bot idles or simply works", () => {
    expect(petSpeaks({ mood: "idle", activity: undefined })).toBe(false);
    expect(petSpeaks({ mood: "working", activity: "Thinking" })).toBe(false);
    expect(petSpeaks({ mood: "paused", activity: "Offline" })).toBe(false);
  });
});
