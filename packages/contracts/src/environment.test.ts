import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor } from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "kingscode-launcher", launcher: "/opt/bin/kingscode", baseDir: "/data/kingscode" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = {
      kind: "kingscode-launcher",
      launcher: "/opt/bin/kingscode ",
      baseDir: " /data/kingscode ",
    };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "kingscode-launcher", launcher: "kingscode" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });

  it("keeps scheduledMessages optional and reads its advertised triggers and payload versions", () => {
    expect(decodeDescriptor(descriptor).capabilities.scheduledMessages).toBeUndefined();

    const capability = {
      triggers: ["at", "usage_reset", "after_turn", "future_trigger"],
      payloadVersions: [1, 2],
    };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, scheduledMessages: capability },
      }).capabilities.scheduledMessages,
    ).toEqual(capability);

    // A malformed future capability drops the capability rather than the whole descriptor.
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: {
          ...descriptor.capabilities,
          scheduledMessages: { triggers: "at", payloadVersions: [1] },
        },
      }).capabilities.scheduledMessages,
    ).toBeUndefined();
  });
});
