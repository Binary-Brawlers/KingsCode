import {
  BearerConnectionTarget,
  SshConnectionTarget,
  SshConnectionProfile,
} from "@kingscode/client-runtime/connection";
import * as Option from "effect/Option";
import { type AdvertisedEndpoint, type DesktopWslState, EnvironmentId } from "@kingscode/contracts";
import { buildPairingAppLink, resolveRemotePairingTarget } from "@kingscode/shared/remote";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  activeSshTarget,
  applyWslEnableSelection,
  canInstallSshService,
  runSshMaintenance,
  isServerNetworkAccessible,
  parseManualDesktopSshTarget,
  parsePairingUrlFields,
  resolveAccessEnvironmentId,
  resolveAdvertisedEndpointPairingUrl,
  resolveCurrentOriginPairingUrl,
  resolveTailscaleServeBaseUrl,
  selectQrEndpointOption,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "relay:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["relay:read"],
    },
    {
      label: "keeps terminal:read when terminal:operate is cleared",
      current: ["terminal:read", "terminal:operate"],
      scope: "terminal:operate",
      checked: false,
      expected: ["terminal:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("SSH maintenance", () => {
  it("only manages the SSH profile for the connected route and environment", () => {
    const base = { environmentId: EnvironmentId.make("machine"), label: "Machine" };
    const route = (connectionId: string) => ({
      target: new SshConnectionTarget({ ...base, connectionId }),
      profile: Option.some(
        new SshConnectionProfile({
          ...base,
          connectionId,
          target: { alias: connectionId, hostname: "host", username: null, port: null },
        }),
      ),
    });
    const first = route("primary");
    const second = route("backup");
    const routes = [first, second];
    expect(activeSshTarget(routes, second.target)?.alias).toBe("backup");
    expect(
      activeSshTarget(routes, new BearerConnectionTarget({ ...base, connectionId: "primary" })),
    ).toBeNull();
    expect(activeSshTarget(routes, null)).toBeNull();
    expect(
      activeSshTarget(
        routes,
        new SshConnectionTarget({
          ...base,
          connectionId: "primary",
          environmentId: EnvironmentId.make("another"),
        }),
      ),
    ).toBeNull();
    expect(activeSshTarget([{ ...first, profile: second.profile }], first.target)).toBeNull();
  });

  it("only offers installation on a verified inactive user manager", () => {
    const available = { supported: true, installed: false, state: "inactive", enabled: null };
    expect(canInstallSshService(available)).toBe(true);
    for (const change of [
      { installed: true },
      { supported: false },
      { state: "unknown" },
      { state: "active" },
      { enabled: false },
    ]) {
      expect(canInstallSshService({ ...available, ...change })).toBe(false);
    }
  });

  it("requires explicit confirmation, including when no confirmation host is available", async () => {
    const apply = vi.fn(async () => "version");
    const reconnect = vi.fn();
    await runSshMaintenance(() => undefined, apply, reconnect);
    await runSshMaintenance(async () => false, apply, reconnect);
    expect(apply).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("reconnects after the command settles even when a restart fails", async () => {
    const reconnect = vi.fn();
    const apply = vi.fn(async () => {
      expect(reconnect).not.toHaveBeenCalled();
      throw new Error("restart failed");
    });
    await expect(runSshMaintenance(async () => true, apply, reconnect)).rejects.toThrow(
      "restart failed",
    );
    expect(reconnect).toHaveBeenCalledOnce();
    expect(
      await runSshMaintenance(
        async () => true,
        async () => "1.2.3",
        reconnect,
      ),
    ).toBe("1.2.3");
    expect(reconnect).toHaveBeenCalledTimes(2);
  });
});

describe("parseManualDesktopSshTarget", () => {
  it.each(["22.5", "1e3", "2222garbage"])("rejects explicit port %j", (port) => {
    expect(() => parseManualDesktopSshTarget({ host: "devbox", username: "", port })).toThrow(
      "SSH port must be between 1 and 65535.",
    );
  });
});

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["kingscode://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["http://localhost:5173/", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
    ["http://192.168.1.20:3773/", "http://192.168.1.20:3773/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });

  it("includes available alternates on a current-origin link", () => {
    const alternate = "http://192.168.1.20:3773";
    expect(
      resolveCurrentOriginPairingUrl("abc", "https://proxy.example.com/settings", [alternate]),
    ).toBe("https://proxy.example.com/pair#token=abc&route=http%3A%2F%2F192.168.1.20%3A3773");
  });
});

describe("resolveTailscaleServeBaseUrl", () => {
  it.each([
    ["https://host.tail.ts.net:441/", 443, "https://host.tail.ts.net"],
    ["https://host.tail.ts.net:441/", 444, "https://host.tail.ts.net:444"],
  ] as const)("previews %s on port %i", (httpBaseUrl, port, expected) => {
    expect(resolveTailscaleServeBaseUrl({ httpBaseUrl }, port, true)).toBe(expected);
  });

  it("returns null without a pending endpoint", () => {
    expect(resolveTailscaleServeBaseUrl(null, 443, true)).toBeNull();
  });

  it.each([
    ["https://host.tail.ts.net:441/", 0, false],
    ["not a URL", 443, true],
  ] as const)("preserves %s when port %i cannot be previewed", (httpBaseUrl, port, isPortValid) => {
    expect(resolveTailscaleServeBaseUrl({ httpBaseUrl }, port, isPortValid)).toBe(httpBaseUrl);
  });
});

const baseWslState: DesktopWslState = {
  enabled: false,
  distro: null,
  available: true,
  wslOnly: true,
  distros: [],
  preflightError: null,
};

describe("applyWslEnableSelection", () => {
  it("clears WSL-only and updates the distro before enabling both backends", async () => {
    const calls: Array<string> = [];
    let persistedWslOnly = true;
    let persistedDistro: string | null = "Ubuntu";
    const setWslDistro = vi.fn(async (distro: string | null) => {
      calls.push(`setWslDistro:${distro ?? "default"}`);
      persistedDistro = distro;
      return { ...baseWslState, distro, wslOnly: persistedWslOnly };
    });
    const setWslBackendEnabled = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslBackendEnabled:${enabled}`);
      return {
        ...baseWslState,
        enabled,
        distro: persistedDistro,
        wslOnly: persistedWslOnly,
      };
    });
    const setWslOnly = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslOnly:${enabled}`);
      persistedWslOnly = enabled;
      return { ...baseWslState, distro: persistedDistro, wslOnly: enabled };
    });

    const state = await applyWslEnableSelection({
      bridge: { setWslDistro, setWslBackendEnabled, setWslOnly },
      mode: "both",
      nextDistro: "Debian",
      persistedDistro: "Ubuntu",
    });

    expect(calls).toEqual(["setWslOnly:false", "setWslDistro:Debian", "setWslBackendEnabled:true"]);
    expect(state).toMatchObject({ enabled: true, distro: "Debian", wslOnly: false });
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("resolves an explicit selection by unique endpoint id, not the shared preference key", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:http://100.84.12.8:4780", null)?.id).toBe(
      "tailscale-ip:http://100.84.12.8:4780",
    );
  });

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("resolveAccessEnvironmentId", () => {
  const primary = EnvironmentId.make("primary");
  const service = EnvironmentId.make("service");
  const laptop = EnvironmentId.make("laptop");
  it.each([
    {
      label: "defaults to the primary environment",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: primary,
    },
    {
      label: "falls back to a connected saved environment without a primary",
      primaryEnvironmentId: null,
      environments: [
        { environmentId: laptop, connected: false },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: service,
    },
    {
      label: "keeps an explicit choice",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: laptop, connected: false },
      ],
      selected: laptop,
      expected: laptop,
    },
    {
      label: "drops a choice that is no longer listed",
      primaryEnvironmentId: null,
      environments: [{ environmentId: service, connected: true }],
      selected: laptop,
      expected: service,
    },
    {
      label: "has nothing to show without environments",
      primaryEnvironmentId: null,
      environments: [],
      selected: null,
      expected: null,
    },
  ])("$label", ({ primaryEnvironmentId, environments, selected, expected }) => {
    expect(resolveAccessEnvironmentId({ primaryEnvironmentId, environments, selected })).toBe(
      expected,
    );
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: [], expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
    { authPolicy: null, directEndpoints: served, expected: false },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("direct advertised endpoint pairing URLs", () => {
  const lanEndpoint: AdvertisedEndpoint = {
    id: "desktop-lan:http://192.168.1.44:43123",
    label: "LAN",
    httpBaseUrl: "http://192.168.1.44:43123",
    wsBaseUrl: "ws://192.168.1.44:43123",
    reachability: "lan",
    source: "desktop-core",
    status: "available",
    isDefault: true,
    provider: { id: "desktop-core", label: "Local network", kind: "core", isAddon: false },
    compatibility: { hostedHttpsApp: "mixed-content-blocked", desktopApp: "compatible" },
  };
  const tailscaleHttpsEndpoint: AdvertisedEndpoint = {
    id: "tailscale-magicdns:https://mac.tailnet.ts.net:8443",
    label: "Tailscale HTTPS",
    httpBaseUrl: "https://mac.tailnet.ts.net:8443",
    wsBaseUrl: "wss://mac.tailnet.ts.net:8443",
    reachability: "private-network",
    source: "desktop-core",
    status: "available",
    isDefault: false,
    provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: false },
    compatibility: { hostedHttpsApp: "compatible", desktopApp: "compatible" },
  };

  it("points directly at the advertised endpoint for both LAN HTTP and Tailscale HTTPS and round-trips via @kingscode/shared/remote", () => {
    vi.stubGlobal("window", { location: { origin: "tauri://localhost" } });
    try {
      const lanUrl = resolveAdvertisedEndpointPairingUrl(lanEndpoint, "PAIR-LAN-123");
      expect(lanUrl).toBe("http://192.168.1.44:43123/pair#token=PAIR-LAN-123");
      expect(parsePairingUrlFields(lanUrl)).toEqual({
        host: "http://192.168.1.44:43123",
        pairingCode: "PAIR-LAN-123",
      });
      expect(resolveRemotePairingTarget({ pairingUrl: lanUrl })).toEqual({
        credential: "PAIR-LAN-123",
        httpBaseUrl: "http://192.168.1.44:43123/",
        wsBaseUrl: "ws://192.168.1.44:43123/",
        routes: ["http://192.168.1.44:43123"],
      });

      // Even when hostedHttpsApp is "compatible", cloudRelay is off so the link targets the
      // machine's own Tailscale HTTPS endpoint rather than an external hosted app.
      const tailscaleUrl = resolveAdvertisedEndpointPairingUrl(
        tailscaleHttpsEndpoint,
        "PAIR-TS-456",
        [lanEndpoint.httpBaseUrl, tailscaleHttpsEndpoint.httpBaseUrl],
      );
      expect(tailscaleUrl).toBe(
        "https://mac.tailnet.ts.net:8443/pair#token=PAIR-TS-456&route=http%3A%2F%2F192.168.1.44%3A43123",
      );
      expect(parsePairingUrlFields(tailscaleUrl)).toEqual({
        host: "https://mac.tailnet.ts.net:8443",
        pairingCode: "PAIR-TS-456",
      });
      expect(resolveRemotePairingTarget({ pairingUrl: tailscaleUrl })).toEqual({
        credential: "PAIR-TS-456",
        httpBaseUrl: "https://mac.tailnet.ts.net:8443/",
        wsBaseUrl: "wss://mac.tailnet.ts.net:8443/",
        routes: ["https://mac.tailnet.ts.net:8443", "http://192.168.1.44:43123"],
      });

      // Query-parameter and kingscode://pair app-link forms parse back identically.
      const queryUrl = "https://mac.tailnet.ts.net:8443/pair?token=PAIR-QUERY-789";
      expect(parsePairingUrlFields(queryUrl)).toEqual({
        host: "https://mac.tailnet.ts.net:8443",
        pairingCode: "PAIR-QUERY-789",
      });
      expect(resolveRemotePairingTarget({ pairingUrl: queryUrl })).toEqual({
        credential: "PAIR-QUERY-789",
        httpBaseUrl: "https://mac.tailnet.ts.net:8443/",
        wsBaseUrl: "wss://mac.tailnet.ts.net:8443/",
        routes: ["https://mac.tailnet.ts.net:8443"],
      });
      expect(parsePairingUrlFields(buildPairingAppLink(tailscaleUrl))).toEqual({
        host: "https://mac.tailnet.ts.net:8443",
        pairingCode: "PAIR-TS-456",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
