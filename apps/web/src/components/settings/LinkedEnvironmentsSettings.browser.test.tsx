import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
  type PeerLinkSummary,
} from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Option from "effect/Option";
import {
  BearerConnectionTarget,
  type PreparedConnection,
} from "@kingscode/client-runtime/connection";
import type { LinkableMachine, LinkRequestItem } from "@kingscode/client-runtime/link-request";
import { ANOTHER_ADDRESS } from "@kingscode/client-runtime/link-request";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { render } from "../../../test/render";
import { LinkRequestCard } from "../chat/LinkRequestCard";
import { LinkEnvironmentDialog, LinkedEnvironmentsSettings } from "./LinkedEnvironmentsSettings";
import { ConnectHostSection, PluginAccess } from "./ConnectSettings";
import { PairPeerAction } from "./ConnectionsSettings";

const hostId = EnvironmentId.make("mac");
const vmLink: PeerLinkSummary = {
  environmentId: EnvironmentId.make("vm"),
  label: "boat-task",
  urls: ["https://boat-task.example.ts.net"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
};

// What the host's `peerLinks.list` answers. The CLI and agents link machines without this client.
const server = vi.hoisted(() => ({
  links: [] as Array<PeerLinkSummary>,
  started: 0,
  interrupted: 0,
  answer: Promise.resolve(),
  machines: [] as LinkableMachine[],
  prepared: null as PreparedConnection | null,
  host: null as PreparedConnection | null,
}));

const mintPairingCode = vi.hoisted(() => vi.fn());
const linkPeer = vi.hoisted(() => vi.fn());
const answerPeer = vi.hoisted(() => vi.fn());
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command, options) => {
      const invoke = actual.useAtomCommand(command, options);
      if (Object.is(command, peerLinkEnvironment.link)) return linkPeer;
      if (Object.is(command, peerLinkEnvironment.answerRequest)) return answerPeer;
      return invoke;
    }) as typeof actual.useAtomCommand,
  };
});
vi.mock(import("~/state/peerPairingCode"), async (original) => ({
  ...(await original()),
  mintPairingCodeOn: mintPairingCode,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { environmentId: hostId, id: ProjectId.make("build"), title: "Build logs" },
    {
      environmentId: vmLink.environmentId,
      id: ProjectId.make("other"),
      title: "Build tools",
    },
  ]) as never,
  useThreadShells: (() => [
    {
      environmentId: vmLink.environmentId,
      id: ThreadId.make("wanted"),
      projectId: ProjectId.make("other"),
    },
  ]) as never,
}));
vi.mock(import("@kingscode/client/daemonBootstrap"), async (original) => ({
  ...(await original()),
  getKingsCodeLocalEnvironmentId: () => hostId,
}));
const requestConnect = vi.hoisted(() => vi.fn());
vi.mock(import("~/connection/connectDaemon"), async (original) => ({
  ...(await original()),
  requestConnectDaemon: requestConnect,
}));
const openRoute = vi.hoisted(() => vi.fn());
vi.mock(import("~/state/peerRoutes"), async (original) => ({
  ...(await original()),
  canOpenPeerRoute: (source, target) => source !== null && target !== null,
  openPeerRoute: openRoute,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  usePreparedConnection: (id) =>
    Option.fromNullishOr(
      [server.prepared, server.host].find(
        (connection) => id !== null && connection?.environmentId === id,
      ),
    ),
  useEnvironmentScope: (id, scope) =>
    id !== null &&
    id === server.prepared?.environmentId &&
    (scope === "access:read" || scope === "access:write"),
}));

function setup() {
  server.links = [];
  server.started = 0;
  server.interrupted = 0;
  server.answer = Promise.resolve();
  server.machines = [];
  server.prepared = null;
  server.host = null;
}

vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom: AtomModule } = await import("effect/reactivity");
  const EffectModule = await import("effect/Effect");
  // The real list query's options: stale-while-revalidate, revalidating only when it is built.
  const list = AtomModule.make(
    EffectModule.gen(function* () {
      server.started += 1;
      yield* EffectModule.promise(() => server.answer);
      return { links: [...server.links] };
    }).pipe(
      EffectModule.onInterrupt(() =>
        EffectModule.sync(() => {
          server.interrupted += 1;
        }),
      ),
    ),
  ).pipe(AtomModule.swr({ staleTime: 10_000, revalidateOnMount: true }));
  const denied = AtomModule.make(false);
  const allowed = AtomModule.make(true);
  return {
    ...actual,
    useLinkableMachines: () => server.machines,
    useLinkThroughRoutes: () => new Map(),
    useLinkBackOffers: () => ({ source: null, offerFor: () => ({ kind: "hidden" }) }),
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      list: (() => list) as never,
      link: { ...actual.peerLinkEnvironment.link, permissionAtom: () => denied },
      unlink: { ...actual.peerLinkEnvironment.unlink, permissionAtom: () => denied },
      answerRequest: { ...actual.peerLinkEnvironment.answerRequest, permissionAtom: () => allowed },
    },
  };
});

/** Stands in for the chat composer, which reads the same list while a thread is open. */
function ComposerReader() {
  const result = useAtomValue(peerLinkEnvironment.list({ environmentId: hostId, input: {} }));
  return AsyncResult.isSuccess(result) ? <p>Composer loaded</p> : null;
}

describe("LinkedEnvironmentsSettings", () => {
  it("mints a one-use code from Sharing & access for the selected project and workspace", async () => {
    mintPairingCode.mockReset();
    mintPairingCode.mockResolvedValue(Result.succeed("SCOPED-FIXTURE"));
    await using screen = await render(<PairPeerAction environmentId={hostId} />);

    await screen.getByRole("button", { name: "Pair peer" }).click();
    await screen.getByText("All registered projects", { exact: true }).click();
    await expect.element(screen.getByRole("button", { name: "Create peer code" })).toBeDisabled();
    await screen.getByText("Build logs", { exact: true }).click();
    expect(screen.getByText("Build tools", { exact: true }).query()).toBeNull();
    await screen.getByText("Also allow execution in local checkouts", { exact: true }).click();
    await screen.getByRole("button", { name: "Create peer code" }).click();
    await expect.element(screen.getByLabelText("Peer pairing code")).toHaveValue("SCOPED-FIXTURE");
    expect(mintPairingCode).toHaveBeenCalledWith(hostId, "read-only", {
      projectIds: ["build"],
      workspace: "local-and-worktree",
      allowClientPairing: false,
    });
    await screen.getByRole("button", { name: "Done" }).click();
    await screen.getByRole("button", { name: "Pair peer" }).click();
    expect(screen.getByLabelText("Peer pairing code").query()).toBeNull();
  });

  it("blocks plaintext remote addresses and accepts an explicitly entered loopback forward", async () => {
    await using screen = await render(
      <LinkEnvironmentDialog
        environmentId={hostId}
        open
        onOpenChange={() => {}}
        prefill={{ choice: ANOTHER_ADDRESS }}
      />,
    );
    await screen.getByLabelText("Address", { exact: true }).fill("http://192.168.1.100:3773");
    await screen.getByLabelText("Pairing code", { exact: false }).fill("SCOPED-FIXTURE");
    await expect
      .element(screen.getByText("Use HTTPS for remote peer links.", { exact: false }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Link", exact: true })).toBeDisabled();
    await screen.getByLabelText("Address", { exact: true }).fill("http://127.0.0.1:3773");
    await expect.element(screen.getByRole("button", { name: "Link", exact: true })).toBeEnabled();
  });

  it("uses the authorized endpoint inventory and a scoped code even when it can mint", async () => {
    setup();
    const environmentId = vmLink.environmentId;
    server.prepared = {
      environmentId,
      label: vmLink.label,
      httpBaseUrl: "https://connected.example",
      socketUrl: "wss://connected.example/ws",
      target: BearerConnectionTarget.make({
        environmentId,
        label: vmLink.label,
        connectionId: "fixture",
      }),
      httpAuthorization: { _tag: "Bearer", token: "fixture-owner" },
      descriptor: {
        environmentId,
        label: vmLink.label,
        platform: { os: "linux", arch: "x64", machine: "server" },
        serverVersion: "0.1.0",
        orchestrationProtocolVersion: 2,
        capabilities: {
          repositoryIdentity: false,
          kingsCodePeerLinkProtocol: 1,
          peerLinkPairingCodes: true,
        },
      },
    };
    server.machines = [
      {
        environmentId,
        label: vmLink.label,
        connected: true,
        machine: "server",
        connectOnly: false,
        linked: false,
        urls: ["http://192.168.1.100:3773"],
      },
    ];
    const endpoint = (httpBaseUrl: string, providerId: string, status = "available") => ({
      id: httpBaseUrl,
      label: providerId,
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      provider: { id: providerId, label: providerId, kind: "core", isAddon: false },
      reachability: "public",
      source: "server",
      status,
      compatibility: { desktopApp: "compatible", hostedHttpsApp: "compatible" },
    });
    const fetch = globalThis.fetch;
    using fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) !== "https://connected.example/api/exposure/endpoints")
        return fetch(input, init);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-owner");
      return Response.json({
        endpoints: [
          endpoint("http://127.0.0.1:3773", "core"),
          endpoint("http://192.168.1.100:3773", "core"),
          endpoint("https://public.example", "core"),
          endpoint("https://peer.example.ts.net", "tailscale"),
          endpoint("https://unavailable.example", "core", "unavailable"),
        ],
      });
    });
    mintPairingCode.mockClear();
    linkPeer.mockResolvedValue({ _tag: "Success", value: vmLink });
    try {
      await using screen = await render(
        <LinkEnvironmentDialog
          environmentId={hostId}
          open
          onOpenChange={() => {}}
          prefill={{ choice: environmentId }}
        />,
      );
      await expect
        .poll(() =>
          fetchMock.mock.calls.some(([input]) => String(input).endsWith("/api/exposure/endpoints")),
        )
        .toBe(true);
      await screen.getByText("Use a pairing code I already have", { exact: true }).click();
      await screen.getByRole("textbox", { name: /Pairing code/i }).fill("SCOPED-FIXTURE");
      await screen.getByRole("button", { name: "Link", exact: true }).click();
      expect(linkPeer).toHaveBeenCalledWith({
        environmentId: hostId,
        input: {
          access: "approval-required",
          url: "https://peer.example.ts.net",
          alternateUrls: ["https://public.example"],
          expectedEnvironmentId: environmentId,
          expectedLabel: vmLink.label,
          pairingCode: "SCOPED-FIXTURE",
        },
      });
      expect(mintPairingCode).not.toHaveBeenCalled();
    } finally {
      setup();
      linkPeer.mockReset();
    }
  });

  it("lets the user correct an unsupported address before answering a link request", async () => {
    setup();
    answerPeer.mockReset();
    answerPeer.mockResolvedValue({ _tag: "Success", value: undefined });
    const item: LinkRequestItem = {
      id: TurnItemId.make("item-peer-link-request-1"),
      threadId: ThreadId.make("test-thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: null,
      startedAt: vmLink.linkedAt,
      completedAt: null,
      updatedAt: vmLink.linkedAt,
      type: "link_request",
      reason: "Read build logs on the peer",
      url: "http://192.168.1.100:3773",
      requestedAccess: "read-only",
      linkStatus: "pending",
    };
    await using screen = await render(
      <LinkRequestCard environmentId={hostId} item={item} visibility="local" />,
    );
    await screen.getByRole("button", { name: "Review link…" }).click();
    await expect
      .element(screen.getByText("Use HTTPS for remote peer links.", { exact: false }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(answerPeer).not.toHaveBeenCalled();
    await screen.getByRole("textbox", { name: /Address/i }).fill("http://127.0.0.1:3773");
    await screen.getByRole("button", { name: "Continue" }).click();
    await screen.getByRole("textbox", { name: /Pairing code/i }).fill("SCOPED-FIXTURE");
    await screen.getByRole("button", { name: "Link", exact: true }).click();
    expect(answerPeer).toHaveBeenCalledWith({
      environmentId: hostId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: {
          type: "link",
          urls: ["http://127.0.0.1:3773"],
          access: "read-only",
          pairingCode: "SCOPED-FIXTURE",
        },
      },
    });
    await screen.rerender(
      <LinkRequestCard
        environmentId={hostId}
        item={{ ...item, status: "completed", linkStatus: "linked", linkedLabel: vmLink.label }}
        visibility="local"
      />,
    );
    await expect.element(screen.getByText("Linked boat-task")).toBeVisible();
  });

  it("links the machine that has the requested thread in one confirmation", async () => {
    setup();
    const environmentId = vmLink.environmentId;
    const connection = (id: EnvironmentId): PreparedConnection => ({
      environmentId: id,
      label: id,
      httpBaseUrl: "http://127.0.0.1:41001",
      socketUrl: "ws://127.0.0.1:41001/ws",
      target: BearerConnectionTarget.make({ environmentId: id, label: id, connectionId: id }),
      httpAuthorization: { _tag: "Bearer", token: "fixture-owner" },
      descriptor: {
        environmentId: id,
        label: id,
        platform: { os: "linux", arch: "x64", machine: "server" },
        serverVersion: "0.1.0",
        orchestrationProtocolVersion: 2,
        capabilities: { repositoryIdentity: false, peerLinkPairingCodes: true },
      },
    });
    server.prepared = connection(environmentId);
    server.host = connection(hostId);
    server.machines = [
      {
        environmentId,
        label: vmLink.label,
        connected: true,
        machine: "server",
        connectOnly: false,
        linked: false,
        urls: [],
      },
    ];
    const fetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) =>
        String(input).endsWith("/api/exposure/endpoints")
          ? Response.json({ endpoints: [] })
          : fetch(input, init),
      );
    mintPairingCode.mockReset();
    mintPairingCode.mockResolvedValue(Result.succeed("MINTED-FIXTURE"));
    openRoute.mockResolvedValue("http://127.0.0.1:20001");
    answerPeer.mockReset();
    answerPeer.mockResolvedValue({ _tag: "Success", value: undefined });
    const item: LinkRequestItem = {
      id: TurnItemId.make("item-peer-link-request-2"),
      threadId: ThreadId.make("test-thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: null,
      startedAt: vmLink.linkedAt,
      completedAt: null,
      updatedAt: vmLink.linkedAt,
      type: "link_request",
      reason: "Read the thread you named",
      requestedAccess: "auto",
      wantedThreadId: ThreadId.make("wanted"),
      linkStatus: "pending",
    };
    await using screen = await render(
      <LinkRequestCard environmentId={hostId} item={item} visibility="local" />,
    );
    await screen.getByRole("button", { name: "Review link…" }).click();
    await expect.element(screen.getByText("Build tools", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Read only", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Link", exact: true }).click();
    await expect.poll(() => answerPeer.mock.calls.length).toBe(1);
    expect(mintPairingCode).toHaveBeenCalledWith(environmentId, "read-only", {
      projectIds: ["other"],
      workspace: "worktree-only",
    });
    expect(answerPeer).toHaveBeenCalledWith({
      environmentId: hostId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: {
          type: "link",
          environmentId,
          label: vmLink.label,
          urls: ["http://127.0.0.1:20001"],
          access: "read-only",
          pairingCode: "MINTED-FIXTURE",
        },
      },
    });

    // Adding folders as projects: the card explains what that takes and still preselects nothing.
    mintPairingCode.mockClear();
    const { wantedThreadId: _, ...withoutThread } = item;
    await screen.rerender(
      <LinkRequestCard
        environmentId={hostId}
        item={{
          ...withoutThread,
          id: TurnItemId.make("item-peer-link-request-3"),
          environmentId,
          requestedAccess: "full-access",
          addProjects: true,
        }}
        visibility="local"
      />,
    );
    await screen.getByRole("button", { name: "Review link…" }).click();
    await expect
      .element(screen.getByText("The agent wants to add folders there", { exact: false }))
      .toBeVisible();
    const localWork = screen.getByText("Also allow execution in local checkouts");
    expect(localWork.query()).toBeNull();
    await screen.getByRole("combobox", { name: "Share projects" }).click();
    await screen.getByRole("option", { name: "All projects" }).click();
    await screen.getByRole("combobox", { name: "What agents here may do there" }).click();
    await screen.getByRole("option", { name: /Full access/ }).click();
    await localWork.click();
    await screen.getByRole("button", { name: "Link", exact: true }).click();
    await expect.poll(() => mintPairingCode.mock.calls.length).toBe(1);
    expect(mintPairingCode).toHaveBeenCalledWith(environmentId, "full-access", {
      projectIds: null,
      workspace: "local-and-worktree",
    });
  });

  it("shows a link made elsewhere while the composer keeps the list loaded", async () => {
    setup();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using composer = await render(
      <RegistryContext.Provider value={registry}>
        <ComposerReader />
      </RegistryContext.Provider>,
    );
    await expect.element(composer.getByText("Composer loaded")).toBeVisible();

    server.links = [vmLink];
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkedEnvironmentsSettings
          environmentId={hostId}
          environmentLabel={null}
          isSearchTarget={false}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("heading", { name: "boat-task" })).toBeVisible();
  });

  it("leaves a list that is still loading to answer", async () => {
    setup();
    // useLiveRefresh remembers each view's last read across mounts, so this view gets its own host.
    const loadingHostId = EnvironmentId.make("mac-loading");
    let answer = () => {};
    server.answer = new Promise((resolve) => {
      answer = resolve;
    });
    server.links = [vmLink];
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkedEnvironmentsSettings
          environmentId={loadingHostId}
          environmentLabel={null}
          isSearchTarget={false}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByRole("status")).toBeVisible();

    answer();
    await expect.element(screen.getByRole("heading", { name: "boat-task" })).toBeVisible();
    expect(server).toMatchObject({ started: 1, interrupted: 0 });
  });
});

it("limits a custom MCP plugin to selected local projects and defaults to read-only", async () => {
  const send = vi.fn(async () => null);
  const origin = "https://connect.example.org";
  await using screen = await render(
    <PluginAccess
      status={{
        enabled: true,
        signedIn: false,
        cloud: false,
        joining: null,
        requests: [],
        reachable: true,
        origin,
        label: "Studio",
        routes: [],
        devices: [],
        mcpClients: [],
      }}
      origin={origin}
      busy={false}
      send={send}
    />,
  );
  await screen.getByText("Connect an assistant (Claude, Grok, ChatGPT)").click();
  await screen.getByText("Other", { exact: true }).click();
  await screen.getByLabelText("Assistant name").fill("Team assistant");
  const create = screen.getByRole("button", { name: "Create code" });
  await expect.element(create).toBeDisabled();
  expect(screen.getByText("Build tools", { exact: true }).query()).toBeNull();
  await screen.getByText("Build logs", { exact: true }).click();
  await create.click();
  expect(send).toHaveBeenCalledWith({
    action: "mcp-invite",
    label: "Team assistant",
    projectIds: ["build"],
    access: "read-only",
  });
});

it("keeps approved devices revocable while KingsCode Connect is down", async () => {
  const device = (label: string) => ({ deviceId: label, label, approved: true });
  const answer = (reachable: boolean, labels: string[]) => ({
    status: {
      enabled: true,
      reachable,
      signedIn: false,
      cloud: false,
      joining: null,
      requests: [],
      origin: "https://connect.example.org",
      label: "Studio",
      routes: [],
      devices: labels.map(device),
      mcpClients: [],
    },
    mcpCode: null,
    link: null,
    secret: null,
  });
  requestConnect.mockReset();
  requestConnect.mockResolvedValueOnce(answer(false, ["Phone", "Laptop"]));
  await using screen = await render(<ConnectHostSection />);

  const notice = screen.getByText("KingsCode Connect can't be reached", { exact: true });
  await expect.element(notice).toBeVisible();
  await expect.element(screen.getByRole("status")).toMatchTextContent("You can still revoke them");
  await expect.element(screen.getByLabelText("New device name")).toBeDisabled();
  // Removing a device from the whole account needs the service.
  await expect.element(screen.getByRole("button", { name: "Remove" }).first()).toBeDisabled();

  requestConnect.mockResolvedValueOnce(answer(false, ["Laptop"]));
  await screen.getByRole("button", { name: "Revoke" }).first().click();
  expect(requestConnect).toHaveBeenLastCalledWith({ action: "revoke", deviceId: "Phone" });
  await expect.element(screen.getByText("Phone", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Laptop", { exact: true })).toBeVisible();

  requestConnect.mockResolvedValueOnce(answer(true, ["Laptop"]));
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(screen.getByLabelText("New device name")).toBeEnabled();
  expect(notice.query()).toBeNull();
  await expect.element(screen.getByRole("status")).toBeEmptyDOMElement();
});
