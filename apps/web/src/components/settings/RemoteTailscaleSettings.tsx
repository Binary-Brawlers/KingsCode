import { managedCapabilityDenial } from "@kingscode/client-runtime/contract-labels";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type EnvironmentId,
} from "@kingscode/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { remoteExposure } from "~/bridge/daemonExposure";
import { requestConfirmDialog } from "~/confirmDialog";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useManagedPolicy } from "~/state/managedPolicy";
import { Button } from "../ui/button";
import { isTailscaleHttpsEndpoint } from "./ConnectionsSettings.logic";

type Tailnet = { enabled: boolean; url: string | null };

async function readTailnet(environmentId: EnvironmentId): Promise<Tailnet> {
  const api = remoteExposure(environmentId);
  const state = await api.getServerExposureState();
  if (!state.tailscaleServeEnabled) return { enabled: false, url: null };
  // endpointUrl alone can be the LAN or public address while Serve is starting.
  const endpoints = await api.getAdvertisedEndpoints();
  const endpoint = endpoints.find(
    (item) => isTailscaleHttpsEndpoint(item) && item.status === "available",
  );
  return { enabled: true, url: endpoint?.httpBaseUrl ?? null };
}

export function RemoteTailscaleSettings({
  environmentId,
  host,
  disabled,
}: {
  environmentId: EnvironmentId;
  host: string;
  disabled: boolean;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const denial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "remoteClients",
    useMessages(),
  );
  const [state, setState] = useState<Tailnet | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!canRead) return;
    let active = true;
    setState(null);
    setError(null);
    void readTailnet(environmentId).then(
      (value) => {
        if (active) setState(value);
      },
      (cause) => {
        if (active) setError(String(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [canRead, environmentId, revision]);

  if (!canRead) return null;
  const blocked = disabled || busy || !canWrite || (!state?.enabled && denial !== undefined);
  const toggle = async () => {
    if (!state || blocked) return;
    const enabled = !state.enabled;
    setBusy(true);
    try {
      const confirmed = await requestConfirmDialog(
        enabled
          ? gt(
              "Enable Tailscale Serve on {host}? Devices allowed by your tailnet policy will be able to reach KingsCode over HTTPS. Pairing is still required. SSH stays connected.",
              { host },
            )
          : gt(
              "Turn off Tailscale Serve for KingsCode on {host}? Devices using its HTTPS address will lose access.",
              { host },
            ),
      );
      if (!confirmed || !readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
      setError(null);
      await remoteExposure(environmentId).setTailscaleServeEnabled({ enabled });
      setRevision((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex basis-full flex-wrap items-center gap-x-2 gap-y-1">
      {state ? (
        <>
          <span>{state.enabled ? gt("Tailscale HTTPS on") : gt("Tailscale HTTPS off")}</span>
          <Button size="xs" variant="outline" disabled={blocked} onClick={() => void toggle()}>
            {busy ? gt("Please wait…") : state.enabled ? gt("Turn off") : gt("Set up Tailscale")}
          </Button>
          <p className="basis-full break-words">
            {!state.enabled && denial
              ? denial
              : state.url
                ? gt("Use {url} with a new pairing code in Add route.", { url: state.url })
                : state.enabled
                  ? gt(
                      "Waiting for an advertised HTTPS address. Check Tailscale on the host and refresh.",
                    )
                  : gt("Install Tailscale and sign in on the remote host first.")}
          </p>
        </>
      ) : !error ? (
        gt("Checking Tailscale…")
      ) : null}
      {error ? (
        <span role="alert" className="break-words text-destructive">
          {error}
        </span>
      ) : null}
      {error || (state?.enabled && !state.url) ? (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={disabled || busy}
          onClick={() => setRevision((value) => value + 1)}
        >
          {gt("Refresh Tailscale")}
        </Button>
      ) : null}
    </div>
  );
}
