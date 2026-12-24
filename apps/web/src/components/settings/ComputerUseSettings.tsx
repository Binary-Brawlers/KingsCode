/**
 * Settings → Computer use: the switch that offers agents the computer use tools, and the
 * operating system permissions those tools need on this computer.
 *
 * Permissions belong to the KingsCode app on the machine whose screen is used, so the
 * permission rows always describe the primary (local) environment, whatever scope is selected.
 */
import {
  type ComputerUsePermission,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
} from "@kingscode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import { isMacPlatform } from "@kingscode/shared/keybindings";
import { useGT } from "gt-react";
import { useState } from "react";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function ComputerUseSettingsPanel() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return (
    <SettingsPageContainer>
      <SettingsSection id="computer-use-access" title={gt("Agent access")}>
        <ComputerUseEnabledSetting />
        <ComputerUseBlockedAppsSetting />
        <ComputerUseStopShortcutSetting />
      </SettingsSection>
      {primaryEnvironmentId ? (
        <ComputerUsePermissions environmentId={primaryEnvironmentId} />
      ) : null}
    </SettingsPageContainer>
  );
}

function ComputerUseBlockedAppsSetting() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["computerUseBlockedApps"]}
      title={gt("Blocked apps")}
      description={gt("App IDs that agents cannot access. Enter one app ID per line.")}
      control={
        <Textarea
          aria-label={gt("Blocked app IDs")}
          value={draft ?? settings.computerUseBlockedApps.join("\n")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={(event) => {
            if (draft === null) return;
            const ids = event.target.value
              .split(/\r?\n/)
              .map((app) => app.trim())
              .filter(Boolean);
            updateSettings({ computerUseBlockedApps: [...new Set(ids)] });
            setDraft(null);
          }}
          rows={3}
          className="w-64"
        />
      }
    />
  );
}

function ComputerUseStopShortcutSetting() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["computerUseStopShortcut"]}
      title={gt("Stop shortcut")}
      description={gt(
        "Use a key combination to stop the agent. Leave blank for the default. Changes apply next time computer use starts.",
      )}
      control={
        <Input
          aria-label={gt("Computer use stop shortcut")}
          value={settings.computerUseStopShortcut}
          placeholder={isMacPlatform(navigator.platform) ? "Ctrl+Option+Cmd+." : "Ctrl+Alt+Shift+."}
          onChange={(event) => updateSettings({ computerUseStopShortcut: event.target.value })}
          className="w-56"
        />
      }
    />
  );
}

function ComputerUseEnabledSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      serverScoped
      settingKeys={["computerUseEnabled"]}
      {...searchableSetting("computer-use")}
      description={gt(
        "Agents can autonomously see and control non-blocked desktop apps using your mouse and keyboard while a Stop bar stays visible. Password managers, system settings, and any blocked apps below remain off-limits. Start a new agent session after enabling this.",
      )}
      resetAction={
        settings.computerUseEnabled !== DEFAULT_SERVER_SETTINGS.computerUseEnabled ? (
          <SettingResetButton
            ariaLabel={gt("Reset computer use to default")}
            onClick={() =>
              updateSettings({ computerUseEnabled: DEFAULT_SERVER_SETTINGS.computerUseEnabled })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["computerUseEnabled"]}
          aria-label={gt("Agents can use this computer")}
          checked={settings.computerUseEnabled}
          onCheckedChange={(enabled) => updateSettings({ computerUseEnabled: enabled })}
        />
      }
    />
  );
}

function ComputerUsePermissions({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.computerUseStatus({ environmentId, input: {} }),
  );
  const status = query.data;
  const revokeApproval = useAtomCommand(serverEnvironment.revokeComputerUseApproval);
  const stop = useAtomCommand(serverEnvironment.stopComputerUse);
  if (status === null) return null;

  return (
    <SettingsSection id="computer-use-permissions" title={gt("Permissions on this computer")}>
      {status.activity ? (
        <SettingsRow
          title={gt("Computer in use")}
          description={gt("{agent} is using {app}.", {
            agent: status.activity.agentName,
            app: status.activity.appName,
          })}
          control={
            <Button
              size="xs"
              variant="destructive-outline"
              onClick={() => void stop({ environmentId, input: {} }).then(query.refresh)}
            >
              {gt("Stop")}
            </Button>
          }
        />
      ) : null}
      {status.approvals.map((approval) => (
        <SettingsRow
          key={`${approval.threadId}:${approval.appId}`}
          title={approval.appName}
          description={gt("Allowed in {thread}{turnOnly}.", {
            thread: approval.threadTitle,
            turnOnly: approval.thisTurnOnly ? gt(" for this turn") : "",
          })}
          control={
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                void revokeApproval({
                  environmentId,
                  input: { threadId: approval.threadId, appId: approval.appId },
                }).then(query.refresh)
              }
            >
              {gt("Revoke")}
            </Button>
          }
        />
      ))}
      {status.limitation ? (
        <SettingsRow title={gt("Limitation")} description={status.limitation} />
      ) : null}
      {status.supported && status.permissions.length === 0 && !status.limitation ? (
        <SettingsRow
          title={gt("App access")}
          description={gt(
            "This system does not ask for screen or keyboard permission. Only approve apps you trust the agent to use.",
          )}
        />
      ) : null}
      {status.supported ? (
        status.permissions.map(({ permission, granted }) => (
          <ComputerUsePermissionRow
            key={permission}
            environmentId={environmentId}
            permission={permission}
            granted={granted}
            onRequested={query.refresh}
          />
        ))
      ) : (
        <SettingsRow
          title={gt("Not available")}
          description={status.unsupportedReason ?? gt("Computer use is not available here.")}
        />
      )}
    </SettingsSection>
  );
}

function ComputerUsePermissionRow({
  environmentId,
  permission,
  granted,
  onRequested,
}: {
  readonly environmentId: EnvironmentId;
  readonly permission: ComputerUsePermission;
  readonly granted: boolean;
  readonly onRequested: () => void;
}) {
  const gt = useGT();
  const request = useAtomCommand(serverEnvironment.requestComputerUsePermission);
  const [pending, setPending] = useState(false);
  const copy =
    permission === "screenRecording"
      ? {
          title: gt("Screen Recording"),
          description: gt(
            "Lets agents take screenshots of the apps you approve. macOS may ask you to quit and reopen KingsCode after you allow it.",
          ),
        }
      : {
          title: gt("Accessibility"),
          description: gt(
            "Lets agents read what is in an approved app's windows and click and type in it.",
          ),
        };

  const allow = () => {
    setPending(true);
    void request({ environmentId, input: { permission } })
      .then((result) => {
        if (result._tag === "Success") {
          onRequested();
        } else if (!isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: gt("Could not request {permission}", { permission: copy.title }),
            description: String(squashAtomCommandFailure(result)),
          });
        }
      })
      .finally(() => setPending(false));
  };

  return (
    <SettingsRow
      title={copy.title}
      description={copy.description}
      status={granted ? gt("Allowed") : gt("Not allowed")}
      control={
        granted ? null : (
          <Button size="xs" variant="outline" disabled={pending} onClick={allow}>
            {gt("Allow…")}
          </Button>
        )
      }
    />
  );
}
