import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { parseKingsCodeProjectFile, KingsCodeProjectFileFromJson } from "./kingsCodeProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(KingsCodeProjectFileFromJson);

describe("KingsCodeProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});

describe("parseKingsCodeProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parseKingsCodeProjectFile(`{
        /* See https://kingscode.dev/schema/kingscode.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });
});
