import { EnvironmentId, type HostResourcesSnapshot } from "@kingscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  diskLevel,
  formatBytes,
  formatUsedOfTotal,
  resourceMeters,
} from "@kingscode/shared/hostResourceMeters";
import { resolveMeterMachine, toggledResourceMeterMode } from "./sidebarResourceMeters.logic";

const GIB = 1024 ** 3;
const GB = 1000 ** 3;
const TB = 1000 ** 4;

function snapshot(overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot {
  return {
    sampledAt: 1,
    cpuUtilization: 0.18,
    cpuCount: 10,
    availableMemoryBytes: 32 * GIB - 21.4 * GIB,
    totalMemoryBytes: 32 * GIB,
    disk: { availableBytes: 256 * GB, totalBytes: 512 * GB },
    ...overrides,
  };
}

describe("formatUsedOfTotal", () => {
  it("shows memory in binary gigabytes with one decimal", () => {
    expect(formatUsedOfTotal("memory", 21.4 * GIB, 32 * GIB)).toEqual({
      value: "21.4/32 GB",
      compactValue: "21/32G",
    });
  });

  it("shows disks in whole decimal gigabytes", () => {
    expect(formatUsedOfTotal("disk", 256 * GB, 512 * GB)).toEqual({
      value: "256/512 GB",
      compactValue: "256/512G",
    });
  });

  it("switches disks of a terabyte or more to TB", () => {
    expect(formatUsedOfTotal("disk", 1.2 * TB, 2 * TB)).toEqual({
      value: "1.2/2 TB",
      compactValue: "1.2/2T",
    });
  });
});

describe("formatBytes", () => {
  it("keeps one decimal for small amounts only", () => {
    expect(formatBytes("memory", 1.5 * GIB)).toBe("1.5 GB");
    expect(formatBytes("disk", 142 * GB)).toBe("142 GB");
  });
});

describe("resourceMeters", () => {
  it("builds CPU, memory and disk meters from a snapshot", () => {
    const [cpu, memory, disk] = resourceMeters(snapshot());
    expect(cpu).toMatchObject({ kind: "cpu", value: "18%", level: "normal" });
    expect(cpu.fraction).toBeCloseTo(0.18);
    expect(memory).toMatchObject({ kind: "memory", value: "21.4/32 GB", level: "normal" });
    expect(disk).toMatchObject({ kind: "disk", value: "256/512 GB", level: "normal" });
    expect(disk.fraction).toBeCloseTo(0.5);
  });

  it("leaves every meter empty before the first sample", () => {
    for (const meter of resourceMeters(null)) {
      expect(meter.fraction).toBeNull();
      expect(meter.value).toBeNull();
    }
  });

  it("leaves CPU empty when the server has no reading yet", () => {
    const [cpu] = resourceMeters(snapshot({ cpuUtilization: null }));
    expect(cpu.value).toBeNull();
  });

  it("leaves disk empty when the server could not read it or predates disk stats", () => {
    expect(resourceMeters(snapshot({ disk: null }))[2].value).toBeNull();
    const { disk: _omitted, ...older } = snapshot();
    expect(resourceMeters(older)[2].value).toBeNull();
  });

  it("warns at 80% and turns critical at 90% for CPU and memory", () => {
    expect(resourceMeters(snapshot({ cpuUtilization: 0.79 }))[0].level).toBe("normal");
    expect(resourceMeters(snapshot({ cpuUtilization: 0.8 }))[0].level).toBe("warning");
    expect(resourceMeters(snapshot({ cpuUtilization: 0.9 }))[0].level).toBe("critical");
    expect(
      resourceMeters(snapshot({ availableMemoryBytes: 2 * GIB, totalMemoryBytes: 32 * GIB }))[1]
        .level,
    ).toBe("critical");
  });

  it("clamps impossible readings into range", () => {
    const [cpu, memory] = resourceMeters(
      snapshot({ cpuUtilization: 1.4, availableMemoryBytes: 64 * GIB }),
    );
    expect(cpu.fraction).toBe(1);
    expect(memory.fraction).toBe(0);
  });
});

describe("diskLevel", () => {
  it("judges disks by the space left", () => {
    expect(diskLevel(256 * GB, 512 * GB)).toBe("normal");
    expect(diskLevel(40 * GB, 512 * GB)).toBe("warning");
    // A large disk warns on its share left; a small one on the gigabytes left.
    expect(diskLevel(300 * GB, 4 * TB)).toBe("warning");
    expect(diskLevel(18 * GB, 150 * GB)).toBe("warning");
    expect(diskLevel(9 * GB, 100 * GB)).toBe("critical");
    expect(diskLevel(20 * GB, 512 * GB)).toBe("critical");
  });
});

describe("resolveMeterMachine", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const machines = [
    { environmentId: remote, label: "Server", phase: "offline" as const },
    { environmentId: local, label: "Laptop", phase: "connected" as const },
  ];
  const resolve = (overrides: Partial<Parameters<typeof resolveMeterMachine>[0]> = {}) => {
    const shown = resolveMeterMachine({
      machines,
      pinnedId: null,
      threadEnvironmentId: null,
      primaryId: local,
      ...overrides,
    });
    return shown && [shown.machine.environmentId, shown.pinned];
  };

  it("prefers the pin, then the open thread, then this machine", () => {
    expect(resolve({ pinnedId: local, threadEnvironmentId: remote })).toEqual([local, true]);
    expect(resolve({ threadEnvironmentId: remote })).toEqual([remote, false]);
    expect(resolve()).toEqual([local, false]);
  });

  it("skips machines that are no longer listed", () => {
    const gone = EnvironmentId.make("gone");
    expect(resolve({ pinnedId: gone, threadEnvironmentId: remote })).toEqual([remote, false]);
    expect(resolve({ threadEnvironmentId: gone })).toEqual([local, false]);
    expect(resolve({ primaryId: null })).toEqual([remote, false]);
    expect(resolve({ machines: [] })).toBeNull();
  });
});

describe("toggledResourceMeterMode", () => {
  it("switches between detailed and compact", () => {
    expect(toggledResourceMeterMode("detailed")).toBe("compact");
    expect(toggledResourceMeterMode("compact")).toBe("detailed");
    expect(toggledResourceMeterMode("hidden")).toBe("detailed");
  });
});
