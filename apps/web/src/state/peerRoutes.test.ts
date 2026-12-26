import { expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import { EnvironmentId } from "@kingscode/contracts";
import {
  PrimaryConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
  type PreparedConnection,
} from "@kingscode/client-runtime/connection";
import { appAtomRegistry } from "../rpc/atomRegistry";

import { canOpenPeerRoute, openPeerRoute, peerRoutePort } from "./peerRoutes";

it("takes a port only from a plain loopback origin", () => {
  expect(peerRoutePort("http://127.0.0.1:20001")).toBe(20_001);
  for (const answer of [
    null,
    20_001,
    "http://127.0.0.1",
    "http://127.0.0.1:0",
    "http://127.0.0.1:70000",
    "http://127.0.0.1:20001/path",
    "http://user@127.0.0.1:20001",
    "http://10.0.0.1:20001",
    "https://127.0.0.1:20001",
  ]) {
    expect(peerRoutePort(answer)).toBeNull();
  }
});

it("restores the reverse route only when the desktop confirms an active grant", async () => {
  const desktop: PreparedConnection = {
    environmentId: EnvironmentId.make("desktop"),
    label: "Desktop",
    httpBaseUrl: "http://127.0.0.1:1234",
    socketUrl: "ws://127.0.0.1:1234/ws",
    httpAuthorization: { _tag: "Bearer", token: "fixture" },
    target: PrimaryConnectionTarget.make({
      environmentId: EnvironmentId.make("desktop"),
      label: "Desktop",
      httpBaseUrl: "http://127.0.0.1:1234",
      wsBaseUrl: "ws://127.0.0.1:1234",
    }),
  };
  const remote = {
    environmentId: EnvironmentId.make("remote"),
    label: "Remote",
    connectionId: "ssh",
  };
  const server = { ...desktop, ...remote, target: SshConnectionTarget.make(remote) };
  const target = { alias: "server", hostname: "server.example", username: null, port: null };
  const profile = Option.some(SshConnectionProfile.make({ ...remote, target }));
  using _catalog = vi.spyOn(appAtomRegistry, "get").mockReturnValue({
    entries: new Map([[remote.environmentId, { target: server.target, profile }]]),
  });
  const openSshPeerRoute = vi.fn();
  vi.stubGlobal("window", { desktopBridge: { openSshPeerRoute } });
  try {
    const options = { linkedEnvironmentId: remote.environmentId };
    const url = "http://127.0.0.1:20001";
    using request = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ httpBaseUrl: null }))
      .mockResolvedValueOnce(Response.json({ httpBaseUrl: url }));
    expect(canOpenPeerRoute(server, desktop)).toBe(true);
    expect(canOpenPeerRoute(desktop, server)).toBe(true);
    expect(canOpenPeerRoute(server, server)).toBe(false);
    expect(await openPeerRoute(server, desktop, options)).toBeNull();
    expect(await openPeerRoute(server, desktop, options)).toBeNull();
    expect(openSshPeerRoute).not.toHaveBeenCalled();
    expect(await openPeerRoute(server, desktop, options)).toBe(url);
    expect(request).toHaveBeenLastCalledWith(
      new URL("/api/peer-link/endpoint", desktop.httpBaseUrl),
      expect.objectContaining({ body: JSON.stringify(options), redirect: "error" }),
    );
    expect(openSshPeerRoute).toHaveBeenCalledWith({
      source: target,
      target: null,
      targetPort: 20_001,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
