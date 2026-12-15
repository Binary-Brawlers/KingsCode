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
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";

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
      </SettingsSection>
      {primaryEnvironmentId ? (
        <ComputerUsePermissions environmentId={primaryEnvironmentId} />
      ) : null}
    </SettingsPageContainer>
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
        "Let agents list the apps on this computer and check what computer use needs. Applies when an agent session next starts. Agents never get it in bot chats or Plan mode.",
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
  if (status === null) return null;

  return (
    <SettingsSection id="computer-use-permissions" title={gt("Permissions on this computer")}>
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
