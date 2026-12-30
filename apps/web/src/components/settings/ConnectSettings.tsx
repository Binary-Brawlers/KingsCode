import { getKingsCodeLocalEnvironmentId } from "@kingscode/client/daemonBootstrap";
import { EnvironmentId } from "@kingscode/contracts";
import { useProjects } from "~/state/entities";
import { useAtomValue } from "@effect/atom-react";
import type { ConnectLink, ConnectMachine } from "@kingscode/client/connect";
import {
  type ConnectJoin,
  type ConnectRequest,
  requestConnectKey,
} from "@kingscode/client/connectPairing";
import { T, useGT } from "gt-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import {
  connectDismissedAtom,
  connectStateAtom,
  connectWithLink,
  connectWithLinkText,
  disconnectConnect,
  refreshConnect,
  restoreConnectMachine,
} from "~/connection/connect";
import {
  canManageConnectHost,
  type ConnectDaemonRequest,
  type ConnectDaemonResult,
  type ConnectDevice,
  type ConnectHostFormError,
  type ConnectHostStatus,
  type ConnectJoiningMachine,
  type ConnectPairingRequest,
  parseConnectHostForm,
  requestConnectDaemon,
  requestShareableMachines,
  type ShareableMachine,
} from "~/connection/connectDaemon";
import { requestConfirmDialog } from "~/confirmDialog";
import { QRCodeSvg } from "../ui/qr-code";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { type CloudSignInMethod, CloudSignInDialog } from "./CloudSignInDialog";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const SERVICE_ORIGIN_EXAMPLE = "https://connect.example.com";
const ROUTES_EXAMPLE = "https://studio.example.com";
const JOINING_POLL_MS = 2_000;
const REQUESTS_POLL_MS = 3_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function localEnvId(): EnvironmentId | null {
  const id = getKingsCodeLocalEnvironmentId();
  return id === null ? null : EnvironmentId.make(id);
}

function PairingCode({ code }: { readonly code: string }) {
  return (
    <code className="rounded-md border border-border bg-muted/40 px-2.5 py-1 font-mono text-sm tracking-widest text-foreground">
      {code}
    </code>
  );
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-foreground">{label}</span>
      {children}
    </label>
  );
}

function CopySecretButton({ value, label }: { readonly value: string; readonly label: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not copy"),
          description: error.message,
        }),
      ),
  });
  return (
    <Button size="xs" variant="outline" onClick={() => copyToClipboard(value)}>
      {isCopied ? gt("Copied") : label}
    </Button>
  );
}

function ItemRow({
  title,
  detail,
  children,
}: {
  readonly title: string;
  readonly detail: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground">{detail}</p>
        </div>
        {children ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div>
        ) : null}
      </div>
    </div>
  );
}

export function ConnectSettings() {
  return canManageConnectHost() ? <ConnectHostSection /> : <ConnectMachinesSection />;
}

function pairingProgressDetail(
  gt: ReturnType<typeof useGT>,
  label: string,
  progress: ConnectRequest["progress"],
): string {
  switch (progress) {
    case "connecting":
      return gt("Connecting…");
    case "waiting":
      return gt("Approve this device on {label} if the codes match.", { label });
    case "accepted":
      return gt("Approved on {label}. Confirm the codes matched to finish.", { label });
    case "declined":
      return gt("Declined on {label}.", { label });
    case "offline":
      return gt("Offline");
    case "failed":
      return gt("Could not reach {label}.", { label });
  }
}

/** The account this app is signed in to, and the machines on it. */
function ConnectMachinesSection() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const state = useAtomValue(connectStateAtom);
  const dismissed = useAtomValue(connectDismissedAtom);
  const hasDaemon = canManageConnectHost();
  const localId = localEnvId();
  const [linkText, setLinkText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signInMethod, setSignInMethod] = useState<CloudSignInMethod | null>(null);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [pairingRequests, setPairingRequests] = useState<readonly ConnectRequest[] | null>(null);
  const pairingRef = useRef<ReturnType<typeof requestConnectKey> | null>(null);
  // Changes when a join is cancelled or the page closes, so a late answer is ignored.
  const joinAttempt = useRef(0);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads whether the local daemon is signed in to Cloud when the page opens
  useEffect(() => {
    if (!hasDaemon || state.status !== "off") return;
    let active = true;
    requestConnectDaemon({ action: "status" }).then(
      (result) => {
        if (active) setSignedIn(result.status.signedIn);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [hasDaemon, state.status]);

  useEffect(() => {
    return () => {
      joinAttempt.current += 1;
      pairingRef.current?.cancel();
      pairingRef.current = null;
    };
  }, []);

  const cancelPairing = () => {
    joinAttempt.current += 1;
    pairingRef.current?.cancel();
    pairingRef.current = null;
    setPairingRequests(null);
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const startCloudJoin = () =>
    run(async () => {
      cancelPairing();
      const attempt = joinAttempt.current;
      const result = await requestConnectDaemon({ action: "cloud-join" });
      if (attempt !== joinAttempt.current) return;
      if (result.error) {
        setError(result.error);
        return;
      }
      const join: ConnectJoin | null = result.join;
      if (join === null) {
        setError(gt("Could not start KingsCode Connect sign-in."));
        return;
      }
      pairingRef.current = requestConnectKey(
        join,
        (size) => crypto.getRandomValues(new Uint8Array(size)),
        (requests) => setPairingRequests(requests),
      );
    });

  const confirmPairing = (environmentId: string) =>
    run(async () => {
      const session = pairingRef.current;
      if (session === null) return;
      // Kept until connected, so a failed connection can be retried without a new approval.
      await connectWithLink(session.confirm(environmentId));
      pairingRef.current = null;
      setPairingRequests(null);
    });

  const connect = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await connectWithLinkText(linkText);
      setLinkText("");
    });
  };

  const disconnect = async () => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Disconnect this app from KingsCode Connect?\nIts machines are removed from this device, with their cached threads. Environments you added another way stay.",
      ),
      { variant: "destructive" },
    );
    if (confirmed === true) await run(disconnectConnect);
  };

  const routeText = (machine: ConnectMachine): string => {
    if (dismissed.has(machine.environmentId)) return gt("Removed from this device");
    if (machine.route === "pending") {
      return gt("Waiting for approval. Approve this device on that machine.");
    }
    if (!machine.online || machine.route === "offline") return gt("Offline");
    return machine.route === "direct" ? gt("Online, direct") : gt("Online, through the relay");
  };

  const shownError = error ?? state.error;

  const linkForm = (
    <form className="space-y-3" onSubmit={connect}>
      <p className="text-xs text-muted-foreground">
        <T>
          Paste a link created on one of your machines to reach all of them from this app. The link
          is a credential: don't share it.
        </T>
      </p>
      {/* A password field keeps the credential off the screen. */}
      <Input
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={gt("Connect link")}
        placeholder={gt("Connect link")}
        value={linkText}
        disabled={busy}
        onChange={(event) => setLinkText(event.target.value)}
      />
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={busy || state.status === "connecting" || linkText.trim() === ""}
      >
        {busy || state.status === "connecting" ? gt("Connecting…") : gt("Connect")}
      </Button>
    </form>
  );

  return (
    <SettingsSection
      {...searchableSetting("connect-machines")}
      headerAction={
        state.status === "on" ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => void run(refreshConnect)}
          >
            <T>Refresh</T>
          </Button>
        ) : null
      }
    >
      {state.status === "on" ? (
        <SettingsRow
          title={gt("Connected")}
          description={state.origin}
          status={
            shownError ? (
              <span role="alert" className="text-destructive">
                {shownError}
              </span>
            ) : null
          }
          control={
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={busy}
              onClick={() => void disconnect()}
            >
              <T>Disconnect</T>
            </Button>
          }
        />
      ) : state.status === "loading" ? (
        <SettingsRow title={gt("Loading…")} />
      ) : hasDaemon && localId !== null ? (
        <div className="space-y-3 px-3 py-3 sm:px-4">
          {pairingRequests !== null ? (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                <T>
                  Approve this app on one of your computers, then confirm the matching code here.
                </T>
              </p>
              {pairingRequests.map((request) => (
                <ItemRow
                  key={request.environmentId}
                  title={request.label}
                  detail={pairingProgressDetail(gt, request.label, request.progress)}
                >
                  {request.code ? <PairingCode code={request.code} /> : null}
                  {request.progress === "accepted" ? (
                    <Button
                      size="xs"
                      disabled={busy}
                      onClick={() => void confirmPairing(request.environmentId)}
                    >
                      <T>Codes match</T>
                    </Button>
                  ) : null}
                </ItemRow>
              ))}
              <Button size="xs" variant="ghost-muted" disabled={busy} onClick={cancelPairing}>
                <T>Cancel</T>
              </Button>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                <T>
                  Sign in with KingsCode Cloud to reach your other computers from this app.
                  Everything stays end-to-end encrypted.
                </T>
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {signedIn ? (
                  <Button
                    size="sm"
                    disabled={busy || state.status === "connecting"}
                    onClick={() => void startCloudJoin()}
                  >
                    {busy ? gt("Connecting…") : gt("Connect with KingsCode Cloud")}
                  </Button>
                ) : (
                  <>
                    <Button size="sm" disabled={busy} onClick={() => setSignInMethod("github")}>
                      <T>Sign in with GitHub</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setSignInMethod("email")}
                    >
                      <T>Sign in with email</T>
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}
          {shownError ? (
            <p role="alert" className="text-xs text-destructive">
              {shownError}
            </p>
          ) : null}
          <details className="pt-1 text-xs">
            <summary className="cursor-pointer font-medium text-muted-foreground">
              <T>Connect with a link instead (self-hosted)</T>
            </summary>
            <div className="mt-3">{linkForm}</div>
          </details>
          <CloudSignInDialog
            environmentId={localId}
            method={signInMethod}
            onClose={() => setSignInMethod(null)}
            onSignedIn={() => {
              setSignInMethod(null);
              setSignedIn(true);
              void startCloudJoin();
            }}
            onLateSignIn={() => setSignedIn(true)}
          />
        </div>
      ) : (
        <div className="space-y-3 px-3 py-3 sm:px-4">
          {linkForm}
          {shownError ? (
            <p role="alert" className="text-xs text-destructive">
              {shownError}
            </p>
          ) : null}
        </div>
      )}
      {state.machines
        .filter((machine) => machine.environmentId !== localId)
        .map((machine) => (
          <ItemRow
            key={machine.environmentId}
            title={machine.label || machine.environmentId}
            detail={routeText(machine)}
          >
            {dismissed.has(machine.environmentId) ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void run(() => restoreConnectMachine(machine))}
              >
                <T>Add back</T>
              </Button>
            ) : null}
          </ItemRow>
        ))}
      {state.status === "on" &&
      state.synced &&
      state.machines.filter((machine) => machine.environmentId !== localId).length === 0 ? (
        <SettingsRow title={gt("No other computers on this account yet")} />
      ) : null}
    </SettingsSection>
  );
}

/** Unified KingsCode Connect section on desktop: manages this computer, your other computers, and devices. */
export function ConnectHostSection() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const clientState = useAtomValue(connectStateAtom);
  const dismissed = useAtomValue(connectDismissedAtom);
  const localId = localEnvId();
  const [status, setStatus] = useState<ConnectHostStatus | null>(null);
  // Both are shown once and kept only here, until dismissed or the page closes.
  const [secret, setSecret] = useState<string | null>(null);
  const [invite, setInvite] = useState<{
    readonly label: string;
    readonly link: ConnectLink;
  } | null>(null);
  const [inviteLabel, setInviteLabel] = useState("");
  const [computerLabel, setComputerLabel] = useState("");
  const [clientLinkText, setClientLinkText] = useState("");
  const [clientPairingRequests, setClientPairingRequests] = useState<
    readonly ConnectRequest[] | null
  >(null);
  const clientPairingRef = useRef<ReturnType<typeof requestConnectKey> | null>(null);
  const clientJoinAttempt = useRef(0);
  const migratedDeviceRef = useRef<string | null>(null);
  const autoLinkedRef = useRef(false);
  const [signInMethod, setSignInMethod] = useState<CloudSignInMethod | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads the local daemon's status over HTTP when the page opens
  useEffect(() => {
    let active = true;
    requestConnectDaemon({ action: "status" }).then(
      (result) => {
        if (active) setStatus(result.status);
      },
      (cause) => {
        if (active) setError(errorText(cause));
      },
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      clientJoinAttempt.current += 1;
      clientPairingRef.current?.cancel();
      clientPairingRef.current = null;
    };
  }, []);

  const isJoining = status !== null && !status.enabled && status.joining !== null;
  const isWatchingRequests = status !== null && status.enabled && status.cloud;

  // Poll the local daemon while waiting for pairing codes or incoming requests.
  useEffect(() => {
    if (!isJoining && !isWatchingRequests) return;
    let active = true;
    // The daemon answers one request at a time, so a slow relay must not build up a queue.
    let pending = false;
    const intervalMs = isJoining ? JOINING_POLL_MS : REQUESTS_POLL_MS;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      requestConnectDaemon({ action: "status" })
        .then(
          (result) => {
            if (active) setStatus(result.status);
          },
          () => undefined,
        )
        .finally(() => {
          pending = false;
        });
    }, intervalMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isJoining, isWatchingRequests]);

  /** Connects this desktop app using its deterministic computer-scoped desktop link (never creates a duplicate device). */
  const autoLinkDesktopApp = async () => {
    try {
      const created = await requestConnectDaemon({ action: "desktop-link" });
      if (created.link !== null) {
        await connectWithLink(created.link);
        const latest = await requestConnectDaemon({ action: "status" });
        setStatus(latest.status);
      }
    } catch {
      // Host sharing already succeeded; the user can refresh later if needed.
    }
  };

  // Automatically keep a Cloud desktop host linked as a client, and silently migrate any legacy
  // self-invite duplicate device from earlier versions to the deterministic desktop link.
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- syncs local daemon's deterministic desktop link and retires legacy duplicate self-device
  useEffect(() => {
    if (!status?.enabled || !status.cloud || !status.reachable) return;
    if (clientState.status === "off" && !autoLinkedRef.current) {
      autoLinkedRef.current = true;
      void autoLinkDesktopApp();
      return;
    }
    const legacySelfDeviceId = clientState.deviceId;
    if (
      clientState.status === "on" &&
      legacySelfDeviceId !== null &&
      migratedDeviceRef.current !== legacySelfDeviceId &&
      status.devices.some((device) => device.deviceId === legacySelfDeviceId)
    ) {
      migratedDeviceRef.current = legacySelfDeviceId;
      void (async () => {
        try {
          const created = await requestConnectDaemon({ action: "desktop-link" });
          if (created.link !== null) {
            await connectWithLink(created.link);
            const cleaned = await requestConnectDaemon({
              action: "remove",
              deviceId: legacySelfDeviceId,
            });
            setStatus(cleaned.status);
          }
        } catch {
          // Leave existing connection working if migration cannot reach the relay right now.
        }
      })();
    }
  }, [
    status?.enabled,
    status?.cloud,
    status?.reachable,
    status?.devices,
    clientState.status,
    clientState.deviceId,
  ]);

  const send = async (request: ConnectDaemonRequest): Promise<ConnectDaemonResult | null> => {
    setBusy(true);
    setError(null);
    let result: ConnectDaemonResult | null = null;
    try {
      result = await requestConnectDaemon(request);
      setStatus(result.status);
      if (result.error) setError(result.error);
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
    return result;
  };

  const refreshAll = async () => {
    setBusy(true);
    setError(null);
    try {
      const [daemonResult] = await Promise.all([
        requestConnectDaemon({ action: "status" }),
        clientState.status === "on" ? refreshConnect() : Promise.resolve(),
      ]);
      setStatus(daemonResult.status);
      if (daemonResult.error) setError(daemonResult.error);
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const enable = async (request: ConnectDaemonRequest) => {
    const result = await send(request);
    if (result?.secret) setSecret(result.secret);
  };

  const enableWithCloud = async (replace = false) => {
    const label = computerLabel.trim();
    const result = await send({
      action: "cloud-enable",
      ...(label === "" ? {} : { label }),
      ...(replace ? { replace: true } : {}),
    });
    if (result?.status.enabled) {
      setComputerLabel("");
      autoLinkedRef.current = true;
      await autoLinkDesktopApp();
    }
  };

  const confirmJoin = async (machine: ConnectJoiningMachine) => {
    if (machine.code === null) return;
    const result = await send({
      action: "cloud-confirm",
      deviceId: machine.environmentId,
      code: machine.code,
    });
    if (result?.status.enabled) {
      autoLinkedRef.current = true;
      await autoLinkDesktopApp();
    }
  };

  const replaceAccount = async () => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Start a new KingsCode Connect account?\nEvery other computer and phone on your previous account will be disconnected and will need to join again.",
      ),
      { variant: "destructive" },
    );
    if (confirmed === true) await enableWithCloud(true);
  };

  const disable = async () => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Turn off KingsCode Connect on this computer?\nYour other devices will no longer reach this computer, and machines added through Connect will be removed from this app.",
      ),
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    if (await send({ action: "disable" })) {
      setSecret(null);
      setInvite(null);
      autoLinkedRef.current = false;
      if (clientState.status !== "off") {
        await disconnectConnect().catch(() => undefined);
      }
    }
  };

  const disconnectClientOnly = async () => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Disconnect this app from KingsCode Connect?\nIts machines are removed from this device, with their cached threads. Environments you added another way stay.",
      ),
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    setBusy(true);
    setError(null);
    try {
      await disconnectConnect();
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const cancelClientPairing = () => {
    clientJoinAttempt.current += 1;
    clientPairingRef.current?.cancel();
    clientPairingRef.current = null;
    setClientPairingRequests(null);
  };

  const startClientCloudJoin = async () => {
    setBusy(true);
    setError(null);
    try {
      cancelClientPairing();
      const attempt = clientJoinAttempt.current;
      const result = await requestConnectDaemon({ action: "cloud-join" });
      if (attempt !== clientJoinAttempt.current) return;
      if (result.error) {
        setError(result.error);
        setBusy(false);
        return;
      }
      const join: ConnectJoin | null = result.join;
      if (join === null) {
        setError(gt("Could not start KingsCode Connect sign-in."));
        setBusy(false);
        return;
      }
      clientPairingRef.current = requestConnectKey(
        join,
        (size) => crypto.getRandomValues(new Uint8Array(size)),
        (requests) => setClientPairingRequests(requests),
      );
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const confirmClientPairing = async (environmentId: string) => {
    const session = clientPairingRef.current;
    if (session === null) return;
    setBusy(true);
    setError(null);
    try {
      await connectWithLink(session.confirm(environmentId));
      clientPairingRef.current = null;
      setClientPairingRequests(null);
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const connectClientWithText = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await connectWithLinkText(clientLinkText);
      setClientLinkText("");
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const createInvite = async (event: FormEvent) => {
    event.preventDefault();
    const label = inviteLabel.trim();
    const result = await send({ action: "invite", label });
    if (!result) return;
    if (result.link === null) {
      setError(gt("No link was returned for the new device."));
      return;
    }
    setInvite({ label, link: result.link });
    setInviteLabel("");
    await send({ action: "status" });
  };

  const linkThisApp = async (link: ConnectLink) => {
    setBusy(true);
    setError(null);
    try {
      await connectWithLink(link);
      setInvite(null);
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const removeDevice = async (device: ConnectDevice) => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Remove {device} from your account?\nIt loses access to every machine, not only this one. It needs a new link to connect again.",
        { device: device.label },
      ),
      { variant: "destructive" },
    );
    if (confirmed === true) await send({ action: "remove", deviceId: device.deviceId });
  };

  const restoreMachine = async (machine: ConnectMachine) => {
    setBusy(true);
    setError(null);
    try {
      await restoreConnectMachine(machine);
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const renderRequestRow = (request: ConnectPairingRequest) => (
    <ItemRow
      key={request.deviceId}
      title={request.label}
      detail={
        request.kind === "computer"
          ? gt("New computer asking to join. Check that it shows this exact code.")
          : gt("New device asking to join. Check that it shows this exact code.")
      }
    >
      <PairingCode code={request.code} />
      <Button
        size="xs"
        disabled={busy}
        onClick={() =>
          void send({ action: "accept", deviceId: request.deviceId, code: request.code })
        }
      >
        <T>Approve</T>
      </Button>
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={busy}
        onClick={() => void send({ action: "reject", deviceId: request.deviceId })}
      >
        <T>Decline</T>
      </Button>
    </ItemRow>
  );

  const manualInviteForm = (
    <>
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-center"
        onSubmit={(event) => void createInvite(event)}
      >
        <Input
          aria-label={gt("New device name")}
          placeholder={gt("New device name, such as My phone")}
          value={inviteLabel}
          maxLength={100}
          disabled={busy || !status?.reachable}
          onChange={(event) => setInviteLabel(event.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          className="shrink-0"
          disabled={busy || !status?.reachable || inviteLabel.trim() === ""}
        >
          <T>Create link</T>
        </Button>
      </form>
      {invite && (
        <QRCodeSvg
          className="mx-auto my-3"
          size={240}
          marginSize={4}
          value={JSON.stringify(invite.link)}
          title={gt("Scan in KingsCode Connect")}
        />
      )}
      {invite !== null ? (
        <ItemRow
          title={gt("Link for {device}", { device: invite.label })}
          detail={gt(
            "Paste it into KingsCode on that device, or use it in this app. It's a credential and won't be shown again.",
          )}
        >
          <CopySecretButton value={JSON.stringify(invite.link)} label={gt("Copy link")} />
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void linkThisApp(invite.link)}
          >
            <T>Use in this app</T>
          </Button>
          <Button size="xs" variant="ghost-muted" onClick={() => setInvite(null)}>
            <T>Done</T>
          </Button>
        </ItemRow>
      ) : null}
    </>
  );

  const outage =
    status?.enabled && !status.reachable
      ? {
          title: gt("KingsCode Connect can't be reached"),
          detail: gt(
            "Only devices approved on this computer are listed. You can still revoke them.",
          ),
        }
      : null;

  // Build one deduplicated list of OTHER computers on this account (never repeating this computer).
  const clientMachineById = new Map(
    clientState.machines
      .filter((machine) => machine.environmentId !== localId)
      .map((machine) => [machine.environmentId, machine] as const),
  );
  const otherComputers: Array<{
    readonly environmentId: string;
    readonly label: string;
    readonly online: boolean;
    readonly clientMachine: ConnectMachine | null;
  }> = [];
  const seenComputerIds = new Set<string>();
  for (const machine of status?.machines ?? []) {
    if (machine.environmentId === localId || seenComputerIds.has(machine.environmentId)) continue;
    seenComputerIds.add(machine.environmentId);
    const clientMachine = clientMachineById.get(machine.environmentId) ?? null;
    otherComputers.push({
      environmentId: machine.environmentId,
      label: machine.label || clientMachine?.label || machine.environmentId,
      online: clientMachine ? clientMachine.online : machine.online,
      clientMachine,
    });
  }
  for (const [environmentId, clientMachine] of clientMachineById) {
    if (seenComputerIds.has(environmentId)) continue;
    seenComputerIds.add(environmentId);
    otherComputers.push({
      environmentId,
      label: clientMachine.label || environmentId,
      online: clientMachine.online,
      clientMachine,
    });
  }

  // Never show this desktop app's own client registration as a separate device row.
  const visibleDevices = (status?.devices ?? []).filter(
    (device) => device.deviceId !== clientState.deviceId,
  );

  const otherComputerDetail = (computer: (typeof otherComputers)[number]): string => {
    if (dismissed.has(computer.environmentId)) return gt("Removed from this device");
    const route = computer.clientMachine?.route;
    if (!computer.online || route === "offline") return gt("Offline");
    if (route === "pending") {
      return status?.cloud ? gt("Connecting…") : gt("Waiting for approval on that computer");
    }
    if (route === "direct") {
      return gt("Online, direct · Threads can work across machines");
    }
    return gt("Online · Threads can work across machines");
  };

  const shownError = error ?? (status?.enabled ? clientState.error : null);

  return (
    <SettingsSection
      {...searchableSetting("connect-machines")}
      headerAction={
        <div className="flex items-center gap-2">
          {/* Always mounted, so screen readers announce an outage when it starts. */}
          <span role="status" className="sr-only">
            {outage ? `${outage.title}. ${outage.detail}` : null}
          </span>
          {status?.enabled || clientState.status === "on" ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void refreshAll()}
            >
              <T>Refresh</T>
            </Button>
          ) : null}
        </div>
      }
    >
      {shownError ? (
        <p role="alert" className="px-3 py-3 text-xs text-destructive sm:px-4">
          {shownError}
        </p>
      ) : null}
      {status === null ? (
        error ? (
          // Without a status there is nothing to list, but the daemon may still stop sharing.
          <SettingsRow
            title={gt("Sharing status unavailable")}
            control={
              <>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void send({ action: "status" })}
                >
                  <T>Try again</T>
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={busy}
                  onClick={() => void disable()}
                >
                  <T>Turn off</T>
                </Button>
              </>
            }
          />
        ) : (
          <SettingsRow title={gt("Loading…")} />
        )
      ) : status.enabled ? (
        <>
          <SettingsRow
            title={gt("Connected")}
            description={[status.origin, ...status.routes].filter(Boolean).join(" · ")}
            control={
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={busy}
                onClick={() => void disable()}
              >
                <T>Turn off</T>
              </Button>
            }
          />
          <ItemRow
            title={status.label ?? gt("This computer")}
            detail={
              status.reachable
                ? gt("This computer · Connected and sharing")
                : gt("This computer · Reconnecting…")
            }
          />
          {otherComputers.map((computer) => {
            const clientMachine = computer.clientMachine;
            return (
              <ItemRow
                key={computer.environmentId}
                title={computer.label}
                detail={otherComputerDetail(computer)}
              >
                {clientMachine !== null && dismissed.has(computer.environmentId) ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void restoreMachine(clientMachine)}
                  >
                    <T>Add back</T>
                  </Button>
                ) : null}
              </ItemRow>
            );
          })}
          {status.reachable && otherComputers.length === 0 ? (
            <SettingsRow
              title={gt("No other computers connected yet")}
              description={gt(
                "Turn on KingsCode Connect on another computer to link them automatically so threads can read and start work across machines.",
              )}
            />
          ) : null}
        </>
      ) : status.joining !== null ? (
        <div className="space-y-3 px-3 py-3 sm:px-4">
          <p className="text-xs text-muted-foreground">
            <T>
              Approve this computer on one of your other computers, then confirm the matching code
              here.
            </T>
          </p>
          {status.joining.map((machine) => (
            <ItemRow
              key={machine.environmentId}
              title={machine.label}
              detail={pairingProgressDetail(gt, machine.label, machine.progress)}
            >
              {machine.code ? <PairingCode code={machine.code} /> : null}
              {machine.progress === "accepted" && machine.code ? (
                <Button size="xs" disabled={busy} onClick={() => void confirmJoin(machine)}>
                  <T>Codes match</T>
                </Button>
              ) : null}
            </ItemRow>
          ))}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void send({ action: "cloud-cancel" })}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void replaceAccount()}
            >
              <T>Start a new account instead</T>
            </Button>
          </div>
        </div>
      ) : (
        <>
          {clientState.status === "on" ? (
            <>
              <SettingsRow
                title={gt("Connected (client only)")}
                description={clientState.origin}
                control={
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={busy}
                    onClick={() => void disconnectClientOnly()}
                  >
                    <T>Disconnect</T>
                  </Button>
                }
              />
              {otherComputers.map((computer) => (
                <ItemRow
                  key={computer.environmentId}
                  title={computer.label}
                  detail={otherComputerDetail(computer)}
                >
                  {computer.clientMachine !== null && dismissed.has(computer.environmentId) ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void restoreMachine(computer.clientMachine!)}
                    >
                      <T>Add back</T>
                    </Button>
                  ) : null}
                </ItemRow>
              ))}
            </>
          ) : null}
          <div className="space-y-3 px-3 py-3 sm:px-4">
            {status.signedIn ? (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">
                  <T>
                    Turn on KingsCode Connect so your computers and phone can work together
                    automatically — threads on one computer can read from or start threads on
                    another. Everything stays end-to-end encrypted.
                  </T>
                </p>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    aria-label={gt("Name of this computer (optional)")}
                    placeholder={gt("Name of this computer (optional)")}
                    value={computerLabel}
                    maxLength={100}
                    disabled={busy}
                    onChange={(event) => setComputerLabel(event.target.value)}
                  />
                  <Button
                    size="sm"
                    className="shrink-0"
                    disabled={busy}
                    onClick={() => void enableWithCloud(false)}
                  >
                    {busy ? gt("Turning on…") : gt("Turn on KingsCode Connect")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">
                  <T>
                    Sign in with KingsCode Cloud to connect your computers and phone. Connected
                    computers automatically work together and stay end-to-end encrypted.
                  </T>
                </p>
                {localId !== null ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm" disabled={busy} onClick={() => setSignInMethod("github")}>
                      <T>Sign in with GitHub</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setSignInMethod("email")}
                    >
                      <T>Sign in with email</T>
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
            {clientState.status === "off" ? (
              <details className="pt-1 text-xs">
                <summary className="cursor-pointer font-medium text-muted-foreground">
                  <T>Connect without sharing this computer</T>
                </summary>
                <div className="mt-3 space-y-3">
                  {clientPairingRequests !== null ? (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">
                        <T>
                          Approve this app on one of your computers, then confirm the matching code
                          here.
                        </T>
                      </p>
                      {clientPairingRequests.map((request) => (
                        <ItemRow
                          key={request.environmentId}
                          title={request.label}
                          detail={pairingProgressDetail(gt, request.label, request.progress)}
                        >
                          {request.code ? <PairingCode code={request.code} /> : null}
                          {request.progress === "accepted" ? (
                            <Button
                              size="xs"
                              disabled={busy}
                              onClick={() => void confirmClientPairing(request.environmentId)}
                            >
                              <T>Codes match</T>
                            </Button>
                          ) : null}
                        </ItemRow>
                      ))}
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        disabled={busy}
                        onClick={cancelClientPairing}
                      >
                        <T>Cancel</T>
                      </Button>
                    </div>
                  ) : status.signedIn ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void startClientCloudJoin()}
                    >
                      <T>Connect to existing computers</T>
                    </Button>
                  ) : null}
                  <form
                    className="space-y-2"
                    onSubmit={(event) => void connectClientWithText(event)}
                  >
                    <p className="text-xs text-muted-foreground">
                      <T>Or paste a Connect link from another computer:</T>
                    </p>
                    <Input
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={gt("Connect link")}
                      placeholder={gt("Connect link")}
                      value={clientLinkText}
                      disabled={busy}
                      onChange={(event) => setClientLinkText(event.target.value)}
                    />
                    <Button
                      type="submit"
                      size="xs"
                      variant="outline"
                      disabled={busy || clientLinkText.trim() === ""}
                    >
                      <T>Connect with link</T>
                    </Button>
                  </form>
                </div>
              </details>
            ) : null}
            <details className="pt-1 text-xs">
              <summary className="cursor-pointer font-medium text-muted-foreground">
                <T>Use a self-hosted relay (advanced)</T>
              </summary>
              <div className="mt-3">
                <ConnectHostForm busy={busy} onEnable={(request) => void enable(request)} />
              </div>
            </details>
          </div>
        </>
      )}
      {localId !== null ? (
        <CloudSignInDialog
          environmentId={localId}
          method={signInMethod}
          onClose={() => setSignInMethod(null)}
          onSignedIn={() => {
            setSignInMethod(null);
            void enableWithCloud(false);
          }}
          onLateSignIn={() => void send({ action: "status" })}
        />
      ) : null}
      {outage ? (
        <SettingsRow
          title={outage.title}
          description={outage.detail}
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void send({ action: "status" })}
            >
              <T>Try again</T>
            </Button>
          }
        />
      ) : null}
      {secret !== null ? (
        <ItemRow
          title={gt("Save your account secret")}
          detail={gt(
            "Enter it on your other computers to add them to this account. It gives full access to the account and won't be shown again.",
          )}
        >
          <CopySecretButton value={secret} label={gt("Copy secret")} />
          <Button size="xs" variant="ghost-muted" onClick={() => setSecret(null)}>
            <T>Done</T>
          </Button>
        </ItemRow>
      ) : null}
      {status?.enabled && status.requests.length > 0 ? (
        <div className="border-t border-border/60">{status.requests.map(renderRequestRow)}</div>
      ) : null}
      {status?.enabled && status.origin ? (
        <PluginAccess status={status} origin={status.origin} send={send} busy={busy} />
      ) : null}
      {status?.enabled ? (
        <>
          {status.cloud ? (
            <details className="px-3 py-3 text-xs sm:px-4">
              <summary className="cursor-pointer font-medium text-muted-foreground">
                <T>Add a phone or browser with a link</T>
              </summary>
              <div className="mt-3 space-y-2">{manualInviteForm}</div>
            </details>
          ) : (
            <div className="px-3 py-3 sm:px-4">{manualInviteForm}</div>
          )}
          {visibleDevices.map((device) => (
            <ItemRow
              key={device.deviceId}
              title={device.label || device.deviceId}
              detail={
                device.approved
                  ? gt("Other device · Can use this computer")
                  : gt("Other device · Can't use this computer until you approve it")
              }
            >
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void send({
                    action: device.approved ? "revoke" : "approve",
                    deviceId: device.deviceId,
                  })
                }
              >
                {device.approved ? gt("Revoke") : gt("Approve")}
              </Button>
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={busy || !status.reachable}
                onClick={() => void removeDevice(device)}
              >
                <T>Remove</T>
              </Button>
            </ItemRow>
          ))}
        </>
      ) : null}
    </SettingsSection>
  );
}

function ConnectHostForm({
  busy,
  onEnable,
}: {
  readonly busy: boolean;
  readonly onEnable: (request: ConnectDaemonRequest) => void;
}) {
  const gt = useGT();
  const [origin, setOrigin] = useState("");
  const [label, setLabel] = useState("");
  const [routes, setRoutes] = useState("");
  const [secret, setSecret] = useState("");
  const [invalid, setInvalid] = useState<ConnectHostFormError | null>(null);
  const messages: Record<ConnectHostFormError, string> = {
    origin: gt("Enter the service's https address, without a path."),
    label: gt("Enter a name for this computer."),
    routes: gt("Enter up to 12 direct addresses, each an https address without a path."),
    secret: gt("The account secret is 64 hexadecimal characters."),
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseConnectHostForm({ origin, label, routes, secret });
    if ("error" in parsed) {
      setInvalid(parsed.error);
      return;
    }
    setInvalid(null);
    onEnable(parsed.request);
  };

  return (
    <form className="space-y-3 px-3 py-3 sm:px-4" onSubmit={submit}>
      <Field label={gt("Service address")}>
        <Input
          value={origin}
          placeholder={SERVICE_ORIGIN_EXAMPLE}
          disabled={busy}
          spellCheck={false}
          aria-invalid={invalid === "origin"}
          onChange={(event) => setOrigin(event.target.value)}
        />
      </Field>
      <Field label={gt("Name of this computer")}>
        <Input
          value={label}
          maxLength={100}
          disabled={busy}
          aria-invalid={invalid === "label"}
          onChange={(event) => setLabel(event.target.value)}
        />
      </Field>
      <Field label={gt("Direct addresses (optional, one per line, first is tried first)")}>
        <Textarea
          rows={2}
          size="sm"
          value={routes}
          placeholder={ROUTES_EXAMPLE}
          disabled={busy}
          spellCheck={false}
          aria-invalid={invalid === "routes"}
          onChange={(event) => setRoutes(event.target.value)}
        />
      </Field>
      <Field label={gt("Account secret (leave empty for a new account)")}>
        <Input
          type="password"
          autoComplete="off"
          value={secret}
          disabled={busy}
          spellCheck={false}
          aria-invalid={invalid === "secret"}
          onChange={(event) => setSecret(event.target.value)}
        />
      </Field>
      {invalid !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {messages[invalid]}
        </p>
      ) : null}
      <Button type="submit" size="sm" variant="outline" disabled={busy}>
        {busy ? gt("Saving…") : gt("Share this computer")}
      </Button>
    </form>
  );
}

export function PluginAccess({
  status,
  origin,
  send,
  busy,
}: {
  readonly status: ConnectHostStatus;
  readonly origin: string;
  readonly send: (request: ConnectDaemonRequest) => Promise<ConnectDaemonResult | null>;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const local = getKingsCodeLocalEnvironmentId();
  const projects = useProjects().filter((project) => project.environmentId === local);
  const [selected, setSelected] = useState<string[]>([]);
  // Other machines this computer is linked to, loaded when the panel opens.
  const [machines, setMachines] = useState<ReadonlyArray<ShareableMachine>>([]);
  const [selectedRemote, setSelectedRemote] = useState<Record<string, string[]>>({});
  // Radio values double as the saved name. "other" asks for one.
  const apps = ["Claude", "Grok", "ChatGPT", "other"];
  const [app, setApp] = useState("Claude");
  const [customName, setCustomName] = useState("");
  const label = app === "other" ? customName.trim() : app;
  const [access, setAccess] = useState<"read-only" | "approval-required" | "full-access">(
    "read-only",
  );
  const [code, setCode] = useState<string | null>(null);
  const projectIds = projects
    .filter((project) => selected.includes(project.id))
    .map((project) => project.id);
  const machineShares = machines
    .map((machine) => ({
      environmentId: machine.environmentId,
      projectIds: machine.projects
        .filter((project) => selectedRemote[machine.environmentId]?.includes(project.id))
        .map((project) => project.id),
    }))
    .filter((share) => share.projectIds.length > 0);
  const sharedCount =
    projectIds.length + machineShares.reduce((count, share) => count + share.projectIds.length, 0);
  const tooMany =
    projectIds.length > 64 || machineShares.some((share) => share.projectIds.length > 64);
  const toggleRemote = (environmentId: string, projectId: string, checked: boolean) =>
    setSelectedRemote((current) => {
      const chosen = current[environmentId] ?? [];
      return {
        ...current,
        [environmentId]: checked ? [...chosen, projectId] : chosen.filter((id) => id !== projectId),
      };
    });
  const projectTitle = (id: string) =>
    projects.find((project) => project.id === id)?.title ??
    machines.flatMap((machine) => machine.projects).find((project) => project.id === id)?.name ??
    id;
  const url = origin + "/mcp";
  const config = JSON.stringify({ mcpServers: { kingscode: { type: "http", url } } }, null, 2);
  useEffect(() => {
    if (code === null) return;
    const timer = setTimeout(() => setCode(null), 300_000);
    return () => clearTimeout(timer);
  }, [code]);
  // Closing the panel drops a code that is still on its way.
  const attempt = useRef(0);
  const create = async () => {
    const current = ++attempt.current;
    const result = await send({
      action: "mcp-invite",
      label,
      access,
      projectIds,
      machines: machineShares,
    });
    if (current === attempt.current) setCode(result?.mcpCode ?? null);
  };
  return (
    <details
      className="px-3 py-3 text-xs sm:px-4"
      onToggle={(event) => {
        if (event.currentTarget.open) {
          void requestShareableMachines().then(setMachines);
          return;
        }
        attempt.current += 1;
        setCode(null);
      }}
    >
      <summary className="cursor-pointer text-sm font-medium">
        <T>Connect an assistant (Claude, Grok, ChatGPT)</T>
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-muted-foreground">
          <T>
            Choose what to share, then paste the code on the KingsCode page your assistant opens.
            The assistant and the Connect server can read conversations in these projects for up to
            90 days, or until you revoke access.
          </T>
        </p>
        <fieldset disabled={busy || code !== null} className="space-y-2">
          <div className="flex flex-wrap gap-3">
            {apps.map((name) => (
              <label key={name}>
                <input
                  type="radio"
                  name="plugin"
                  checked={app === name}
                  onChange={() => setApp(name)}
                />{" "}
                {name === "other" ? gt("Other") : name}
              </label>
            ))}
          </div>
          {app === "other" ? (
            <Input
              aria-label={gt("Assistant name")}
              placeholder={gt("Assistant name")}
              value={customName}
              maxLength={100}
              onChange={(event) => setCustomName(event.target.value)}
            />
          ) : null}
          <p className="font-medium">
            <T>Select projects to share</T>
          </p>
          <div className="max-h-60 space-y-1 overflow-y-auto">
            {machines.length > 0 ? (
              <p className="text-muted-foreground">
                <T>This computer</T>
              </p>
            ) : null}
            {projects.length === 0 && machines.length === 0 ? (
              <p>
                <T>Add a local project first.</T>
              </p>
            ) : (
              projects.map((project) => (
                <label className="block" key={project.id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(project.id)}
                    onChange={(event) =>
                      setSelected(
                        event.target.checked
                          ? [...selected, project.id]
                          : selected.filter((id) => id !== project.id),
                      )
                    }
                  />{" "}
                  {project.title}
                </label>
              ))
            )}
            {machines.map((machine) => (
              <div key={machine.environmentId} className="space-y-1 pt-1">
                <p className="text-muted-foreground">
                  {machine.online
                    ? machine.label
                    : gt("{machine} (offline, its projects can't be listed)", {
                        machine: machine.label,
                      })}
                </p>
                {machine.projects.map((project) => (
                  <label className="block" key={project.id}>
                    <input
                      type="checkbox"
                      checked={selectedRemote[machine.environmentId]?.includes(project.id) ?? false}
                      onChange={(event) =>
                        toggleRemote(machine.environmentId, project.id, event.target.checked)
                      }
                    />{" "}
                    {project.name}
                  </label>
                ))}
              </div>
            ))}
          </div>
          <p className="font-medium">
            <T>What may it do?</T>
          </p>
          {(
            [
              ["read-only", gt("Read threads only")],
              [
                "approval-required",
                gt("Start and steer agents in separate worktrees that ask before acting"),
              ],
              [
                "full-access",
                gt(
                  "Start and steer agents with up to full access. Without a choice, agents use your default permission mode.",
                ),
              ],
            ] as const
          ).map(([value, text]) => (
            <label className="block" key={value}>
              <input
                type="radio"
                name="plugin-access"
                checked={access === value}
                onChange={() => setAccess(value)}
              />{" "}
              {text}
            </label>
          ))}
        </fieldset>
        {code === null ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !status.reachable || !label || sharedCount === 0 || tooMany}
            onClick={() => void create()}
          >
            {gt("Create code")}
          </Button>
        ) : (
          <div className="space-y-2">
            <p>
              <T>
                Paste this on the KingsCode page your assistant opened. It works once, for 5
                minutes. Never paste it into a chat.
              </T>
            </p>
            <CopySecretButton value={code} label={gt("Copy code")} />{" "}
            <Button size="xs" variant="ghost-muted" onClick={() => setCode(null)}>
              <T>Done</T>
            </Button>
          </div>
        )}
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            <T>KingsCode isn't in your assistant's store?</T>
          </summary>
          <div className="mt-2 space-y-2">
            <p>
              <T>Add a custom connector (remote MCP server) with OAuth sign-in and this address.</T>
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="break-all">{url}</code>
              <CopySecretButton label={gt("Copy address")} value={url} />
              <CopySecretButton label={gt("Copy MCP JSON")} value={config} />
            </div>
          </div>
        </details>
        {status.mcpClients.map((client) => (
          <ItemRow
            key={client.id}
            title={client.label}
            detail={[
              client.access === "read-only"
                ? gt("Read only")
                : client.access === "full-access"
                  ? gt("Can start agents, up to full access")
                  : gt("Can start agents"),
              [
                ...client.projectIds,
                ...(client.machines ?? []).flatMap((share) => share.projectIds),
              ]
                .map(projectTitle)
                .join(", "),
              gt("Expires {date}", { date: new Date(client.expiresAt).toLocaleDateString() }),
            ].join(" · ")}
          >
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={busy}
              onClick={async () => {
                if (
                  await requestConfirmDialog(
                    gt("Revoke access for {app}?", { app: client.label }),
                    { variant: "destructive" },
                  )
                ) {
                  if (await send({ action: "mcp-revoke", deviceId: client.id })) setCode(null);
                }
              }}
            >
              <T>Revoke</T>
            </Button>
          </ItemRow>
        ))}
      </div>
    </details>
  );
}
