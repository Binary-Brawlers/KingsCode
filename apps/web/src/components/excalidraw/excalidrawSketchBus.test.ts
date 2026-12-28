import { describe, expect, it } from "vite-plus/test";

import { placeSketchSummary } from "./excalidrawSketchBus";

const before = "Diagram: Flow (2 elements)\nShapes:\n- API (v1) (rectangle)\nConnections:\n- A --> B";
const after = "Diagram: Flow (3 elements)\nShapes:\n- API $& (rectangle)";

describe("placeSketchSummary", () => {
  it("appends a new summary after what the user wrote", () => {
    expect(placeSketchSummary("", after)).toBe(after);
    expect(placeSketchSummary("Look at this\n", after)).toBe(`Look at this\n\n${after}`);
  });

  it("replaces the earlier summary in place after the composer reflowed it", () => {
    const reflowed = before.replace("\nConnections:", "\n\nConnections:");
    expect(placeSketchSummary(`Intro\n\n${reflowed}\n\nOutro`, after, before)).toBe(
      `Intro\n\n${after}\n\nOutro`,
    );
  });

  it("clears the earlier summary when the sketch is now empty", () => {
    expect(placeSketchSummary(`Intro\n\n${before}`, "", before)).toBe("Intro");
  });

  it("keeps the user's rewrite of a summary and appends the new one", () => {
    expect(placeSketchSummary("Diagram: mine", after, before)).toBe(`Diagram: mine\n\n${after}`);
    expect(placeSketchSummary(`${before}eta`, after, before)).toBe(`${before}eta\n\n${after}`);
  });
});
