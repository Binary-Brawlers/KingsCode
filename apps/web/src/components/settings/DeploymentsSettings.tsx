/**
 * Settings → Deployments: connects the LingoQL account that agents on the selected environment
 * deploy projects to. The API key is sent once and kept by that environment, never read back.
 */
import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { type FormEvent, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SecretInput } from "./SecretInput";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const LINGOQL_URL = "https://lingoql.com";

export function DeploymentsSettingsPanel() {
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      {environment ? (
        <LingoqlConnection
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

function LingoqlConnection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const query = useEnvironmentQuery(serverEnvironment.lingoqlStatus({ environmentId, input: {} }));
  const connect = useAtomCommand(serverEnvironment.connectLingoql, { reportFailure: false });
  const disconnect = useAtomCommand(serverEnvironment.disconnectLingoql, { reportFailure: false });
  const [apiKey, setApiKey] = useState("");
  const [pending, setPending] = useState(false);
  const isConnected = query.data?.connected === true;

  const run = async (
    change: () => ReturnType<typeof connect> | ReturnType<typeof disconnect>,
    failureTitle: string,
  ) => {
    setPending(true);
    const result = await change();
    setPending(false);
    if (result._tag === "Success") {
      setApiKey("");
      query.refresh();
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: error instanceof Error ? error.message : gt("An error occurred."),
      });
    }
  };

  const submitKey = (event: FormEvent) => {
    event.preventDefault();
    void run(
      () => connect({ environmentId, input: { apiKey: apiKey.trim() } }),
      gt("Could not connect LingoQL"),
    );
  };

  return (
    <SettingsSection id="deployments" title={gt("Where projects are deployed")}>
      <SettingsRow
        {...searchableSetting("lingoql")}
        description={gt(
          "Ask an agent to deploy a project and get a public link. Agents can also add domains, read logs and manage your LingoQL workspaces, but never see your API key.",
        )}
        status={
          query.error ??
          (query.data === null ? null : isConnected ? gt("Connected") : gt("Not connected"))
        }
        control={
          isConnected ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={pending || !canChange}
              onClick={() =>
                void run(
                  () => disconnect({ environmentId, input: {} }),
                  gt("Could not disconnect LingoQL"),
                )
              }
            >
              {gt("Disconnect")}
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              onClick={() => void ensureLocalApi().shell.openExternal(LINGOQL_URL)}
            >
              {gt("Open LingoQL")}
            </Button>
          )
        }
      />
      {query.data !== null && !isConnected ? (
        <SettingsRow
          title={gt("API key")}
          description={gt(
            "In LingoQL, open Account settings → Security → API key. Creating a new key there stops the old one from working.",
          )}
          control={
            <form className="flex items-center gap-2" onSubmit={submitKey}>
              <SecretInput
                aria-label={gt("LingoQL API key")}
                className="w-56"
                placeholder="lql_…"
                value={apiKey}
                disabled={pending || !canChange}
                onChange={(event) => setApiKey(event.target.value)}
              />
              <Button
                type="submit"
                size="xs"
                disabled={pending || !canChange || apiKey.trim() === ""}
              >
                {pending ? gt("Checking…") : gt("Connect")}
              </Button>
            </form>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
