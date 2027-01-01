import { EnvironmentId } from "@kingscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { openInFileManagerLabel } from "../preview/fileExplorerLabel";
import { fileManagerActionForPath, shouldShowOpenInPicker } from "./OpenInPicker.logic";

describe("shouldShowOpenInPicker", () => {
  it("shows both local environments when the primary has a separate WSL home", () => {
    const primaryEnvironmentId = EnvironmentId.make("wsl");
    const hostEnvironmentId = EnvironmentId.make("host");
    for (const [activeThreadEnvironmentId, visible] of [
      [primaryEnvironmentId, true],
      [hostEnvironmentId, true],
      [EnvironmentId.make("other"), false],
    ] as const) {
      expect(
        shouldShowOpenInPicker({
          activeProjectName: "Project",
          activeThreadEnvironmentId,
          primaryEnvironmentId,
          hostEnvironmentId,
          remoteOpenMode: "local-exec",
        }),
      ).toBe(visible);
    }
  });
});

describe("fileManagerActionForPath", () => {
  it("opens only folders and shows a file once its read settled on a server that can", () => {
    for (const [isFolder, isSettled, canReveal, action] of [
      [true, false, false, "open"],
      [false, false, true, "unavailable"],
      [false, true, false, "unavailable"],
      [false, true, true, "reveal"],
    ] as const) {
      expect(fileManagerActionForPath({ isFolder, isSettled, canReveal })).toBe(action);
    }
  });
});

it("names the file manager from the platform or explicit reveal kind", () => {
  for (const [platform, kind, label] of [
    ["darwin", "finder", "Open in Finder"],
    ["windows", "file-explorer", "Open in File Explorer"],
    ["linux", "files", "Open in Files"],
  ] as const) {
    expect(openInFileManagerLabel(platform)).toBe(label);
    expect(openInFileManagerLabel(kind)).toBe(label);
  }
});
