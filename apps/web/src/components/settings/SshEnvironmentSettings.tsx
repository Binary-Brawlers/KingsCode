import {
  AuthEnvironmentMaintainScope,
  type DesktopSshEnvironmentTarget,
  type DesktopSshServiceStatus,
  type EnvironmentId,
} from "@kingscode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { requestConfirmDialog } from "~/confirmDialog";
import { getSshCompression, setSshCompression } from "~/connection/sshPreferences";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  canInstallSshService,
  formatDesktopSshConnectionError,
  runSshMaintenance,
  sshServiceSummary,
} from "./ConnectionsSettings.logic";
import { formatDesktopSshTarget } from "./EnvironmentRow";
import { RemoteTailscaleSettings } from "./RemoteTailscaleSettings";
import { SettingsRow } from "./settingsLayout";

export function SshCompressionSetting() {
  const gt = useGT();
  const [enabled, setEnabled] = useState(getSshCompression);
  return (
    <SettingsRow
      title={gt("SSH compression")}
      description={gt(
        "Compress new SSH connections from this device to save bandwidth on slow links. When off, OpenSSH follows your SSH config.",
      )}
      control={
        <Switch
          aria-label={gt("SSH compression")}
          checked={enabled}
          onCheckedChange={(value) => {
            setSshCompression(value);
            setEnabled(value);
          }}
        />
      }
    />
  );
}

export function SshEnvironmentSettings({
  target,
  recoveryOnly = false,
  environmentId,
  updateVersion,
  disabled,
  reconnect,
}: {
  target: DesktopSshEnvironmentTarget;
  /** This route passed the maintenance grant check before protocol negotiation failed. */
  recoveryOnly?: boolean;
  environmentId: EnvironmentId;
  updateVersion: string | null;
  disabled: boolean;
  reconnect: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [status, setStatus] = useState<DesktopSshServiceStatus | null>(null);
  const [busy, setBusy] = useState<"check" | "install" | "update" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bridge = window.desktopBridge;
  const sessionCanMaintain = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canMaintain = recoveryOnly || sessionCanMaintain;
  const confirmMaintenance = async (message: string) =>
    (await requestConfirmDialog(message)) === true &&
    (recoveryOnly || readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope));
  const host = formatDesktopSshTarget(target);
  const lingerWarning = gt(
    "Without systemd lingering, the service may stop after logout. Ask the host administrator about enabling lingering for your user.",
  );

  const check = async () => {
    if (!bridge?.getSshServiceStatus || busy) return;
    setBusy("check");
    setError(null);
    try {
      setStatus(await bridge.getSshServiceStatus(target));
    } catch (cause) {
      setStatus(null);
      setError(formatDesktopSshConnectionError(cause, m));
    } finally {
      setBusy(null);
    }
  };

  const maintain = async (action: "update" | "install") => {
    if (busy || disabled || !canMaintain) return;
    setBusy(action);
    setError(null);
    try {
      if (
        action === "install" &&
        bridge?.installSshService &&
        status &&
        canInstallSshService(status)
      ) {
        const install = bridge.installSshService;
        const message = gt(
          "Install and start a KingsCode user service on {host}? Restarting the daemon interrupts active sessions. KingsCode will reconnect.",
          { host },
        );
        const result = await runSshMaintenance(
          () =>
            confirmMaintenance(
              status.manager === "systemd" && status.linger !== true
                ? `${message}\n\n${lingerWarning}`
                : message,
            ),
          () => install(target, environmentId),
          reconnect,
        );
        if (!result) return;
        setStatus(null);
        toastManager.add({
          type: result.ok ? "success" : "error",
          title: result.ok
            ? gt("Service installed on {host}", { host })
            : gt("Service installation failed on {host}", { host }),
          description:
            result.lingerEnabled === false && result.ok
              ? `${result.message} ${lingerWarning}`
              : result.message,
        });
      } else if (action === "update" && bridge?.updateSshEnvironment && updateVersion) {
        const update = bridge.updateSshEnvironment;
        const version = await runSshMaintenance(
          () =>
            confirmMaintenance(
              gt(
                "Update the daemon on {host} to desktop version {version}? Restarting it interrupts active sessions. KingsCode will reconnect.",
                { host, version: updateVersion },
              ),
            ),
          () => update(target, environmentId),
          reconnect,
        );
        if (!version) return;
        setStatus(null);
        toastManager.add({
          type: "success",
          title: gt("Updated {host} to {version}", { host, version }),
        });
      }
    } catch (cause) {
      setStatus(null);
      // The connection row may unmount while the daemon is restarting.
      toastManager.add({
        type: "error",
        title:
          action === "install"
            ? gt("Service installation failed on {host}", { host })
            : gt("Update failed on {host}", { host }),
        description: formatDesktopSshConnectionError(cause, m),
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {canMaintain && updateVersion && bridge?.updateSshEnvironment ? (
        <Button
          size="xs"
          variant="outline"
          disabled={disabled || !!busy}
          onClick={() => void maintain("update")}
        >
          {busy === "update"
            ? gt("Updating…")
            : gt("Update to {version}", { version: updateVersion })}
        </Button>
      ) : null}
      {!recoveryOnly && bridge?.getSshServiceStatus ? (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={disabled || !!busy}
          onClick={() => void check()}
        >
          {busy === "check"
            ? gt("Checking…")
            : status
              ? gt("Refresh service status")
              : gt("Check service & Tailscale")}
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="basis-full break-words text-destructive">
          {error}
        </p>
      ) : null}
      {status ? (
        <div role="status" className="flex basis-full flex-wrap items-center gap-x-2 gap-y-1">
          <span>{sshServiceSummary(status, m)}</span>
          {canMaintain && canInstallSshService(status) && bridge?.installSshService ? (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled || !!busy}
              onClick={() => void maintain("install")}
            >
              {busy === "install" ? gt("Installing…") : gt("Install service")}
            </Button>
          ) : null}
          {status.detail ? <p className="basis-full break-words">{status.detail}</p> : null}
          {status.supported &&
          (status.state === "unknown" || (!status.installed && !canInstallSshService(status))) ? (
            <p className="basis-full">
              <T>
                Run <code>kingscode service status</code> on the host. Check that your user service
                manager is available, then refresh.
              </T>
            </p>
          ) : null}
          {status.manager === "systemd" && status.linger !== true ? (
            <p className="basis-full">{lingerWarning}</p>
          ) : null}
        </div>
      ) : null}
      {status?.installed && status.dataDirMatches === true ? (
        <RemoteTailscaleSettings
          environmentId={environmentId}
          host={host}
          disabled={disabled || !!busy}
        />
      ) : !recoveryOnly && (status || error || !bridge?.getSshServiceStatus) ? (
        <details className="basis-full">
          <summary className="cursor-pointer hover:text-foreground">
            <T>Set up Tailscale HTTPS</T>
          </summary>
          <p className="mt-1">
            <T>
              For direct access from your tailnet, sign in to Tailscale on the remote host. At the
              next planned restart, use <code>kingscode serve --tailscale</code> with the same data
              directory, or add <code>--tailscale</code> when installing the service. Run{" "}
              <code>kingscode pair</code> there and use the HTTPS pairing link in Add route.
            </T>
          </p>
        </details>
      ) : null}
    </>
  );
}
