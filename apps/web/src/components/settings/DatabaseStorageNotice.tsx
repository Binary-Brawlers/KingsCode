import { thrownErrorMessage } from "@kingscode/client-runtime/errors";
import { m } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import {
  databaseReclaimMinutes,
  type DatabaseStorageStatus,
  type EnvironmentId,
} from "@kingscode/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { canShowDatabaseReclaim } from "./SettingsPanels.logic";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const DismissedEnvironmentIds = Schema.Array(Schema.String);
const reclaimPermissionsAtom = environmentAtomList(
  "web-database-reclaim-permissions",
  serverEnvironment.reclaimDatabaseSpace.permissionAtom,
);

const formatGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/** Offers to reclaim the space on every machine whose database still holds at least 1 GiB of freed pages. */
export function DatabaseStorageNotice({
  environments,
}: {
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>;
}) {
  const gt = useGT();
  const environmentIds = environments.map((environment) => environment.environmentId);
  const recommendations = useAtomValue(
    serverEnvironment.databaseCompactionRecommendations(JSON.stringify(environmentIds)),
  );
  const permissions = useAtomValue(reclaimPermissionsAtom(environmentIdsKey(environmentIds)));
  const [dismissed, setDismissed] = useLocalStorage(
    "database-storage-notice-dismissed",
    [],
    DismissedEnvironmentIds,
  );
  // Only someone who may maintain a machine can do anything about its database.
  const visible = recommendations
    .filter(
      ({ environmentId, status }) =>
        !dismissed.includes(environmentId) &&
        canShowDatabaseReclaim(environmentId, status, environmentIds, permissions),
    )
    .map((recommendation) => ({
      ...recommendation,
      label:
        environments.find(
          (environment) => environment.environmentId === recommendation.environmentId,
        )?.label ?? recommendation.environmentId,
    }));
  if (visible.length === 0) return null;
  return (
    <SettingsSection id="storage-database" title={gt("Database")}>
      <SettingsRow
        title={gt("Reclaim freed database space")}
        description={gt("These databases still hold space freed by history cleanup.")}
      />
      {visible.map(({ environmentId, status, label }) => (
        <ReclaimRow
          key={JSON.stringify([environmentId, status.reclaimFailureCount])}
          environmentId={environmentId}
          label={label}
          status={status}
          dismiss={
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setDismissed((current) => [...current, environmentId])}
            >
              <T>Dismiss</T>
            </Button>
          }
        />
      ))}
    </SettingsSection>
  );
}

function ReclaimRow({
  environmentId,
  label,
  status,
  dismiss,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: DatabaseStorageStatus;
  readonly dismiss: ReactNode;
}) {
  const gt = useGT();
  const reclaim = useAtomCommand(serverEnvironment.reclaimDatabaseSpace);
  const [confirming, setConfirming] = useState(false);
  // Success removes the row. A new failure changes its key, even if a retry fails
  // with the same message before the next status poll.
  const [reclaiming, setReclaiming] = useState(false);
  const minutes = databaseReclaimMinutes(status);
  const amount = formatGiB(status.reclaimableBytes);
  const start = async () => {
    setConfirming(false);
    setReclaiming(true);
    const result = await reclaim({ environmentId, input: {} });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Reclaiming {amount} on {environment}", { amount, environment: label }),
        description: gt("Agents there can start again in about {minutes} min.", { minutes }),
      });
      return;
    }
    setReclaiming(false);
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt("Could not reclaim space on {environment}", { environment: label }),
      description:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt("An error occurred."),
    });
  };
  return (
    <SettingsRow
      title={gt("{amount} on {environment}", { amount, environment: label })}
      description={
        reclaiming || status.reclaimFailure === undefined
          ? gt("Rebuilds the database there. Agents can't work for about {minutes} min.", {
              minutes,
            })
          : gt("The last attempt failed: {reason}", { reason: status.reclaimFailure })
      }
      control={
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            disabled={reclaiming}
            onClick={() => setConfirming(true)}
          >
            {reclaiming ? gt("Reclaiming…") : gt("Reclaim")}
          </Button>
          {dismiss}
          <AlertDialog open={confirming} onOpenChange={setConfirming}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <T>
                    Reclaim <Var>{amount}</Var> on <Var>{label}</Var>?
                  </T>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  <T>
                    KingsCode on <Var>{label}</Var> rebuilds its database. For about{" "}
                    <Var>{minutes}</Var> min, messages can't be sent and agents can't start.
                  </T>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button disabled={reclaiming} onClick={() => void start()}>
                  <T>Reclaim</T>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </div>
      }
    />
  );
}
