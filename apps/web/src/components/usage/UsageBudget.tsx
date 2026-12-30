import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope, type EnvironmentId, sessionGrantsScope } from "@kingscode/contracts";
import { formatUsd } from "@kingscode/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, useLocale } from "gt-react";
import { useState } from "react";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";

const USD_FORMAT = {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
} as const;

interface UsageBudgetTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly budgetUsd: number | null;
  readonly canEdit: boolean;
}

/** Connected environments whose server watches a budget. */
const budgetTargetsAtom = Atom.make((get): readonly UsageBudgetTarget[] =>
  [...get(environmentPresentations.presentationsAtom)].flatMap(([environmentId, environment]) => {
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    if (
      settings === null ||
      environment.connection.phase !== "connected" ||
      environment.serverConfig?.environment.capabilities.usageBudget !== true
    ) {
      return [];
    }
    const session = AsyncResult.getOrElse(
      get(environmentSession.sessionStateAtom(environmentId)),
      () => null,
    );
    return [
      {
        environmentId,
        label: environment.entry.target.label,
        budgetUsd: settings.usageMonthlyBudgetUsd,
        canEdit: session !== null && sessionGrantsScope(session, AuthSettingsWriteScope),
      },
    ];
  }),
);

/** The monthly budget line under the Usage page's cost, and the dialog that edits it. */
export function UsageBudget({
  environmentIds,
}: {
  readonly environmentIds: ReadonlySet<EnvironmentId>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const targets = useAtomValue(budgetTargetsAtom).filter((target) =>
    environmentIds.has(target.environmentId),
  );
  if (!targets.some((target) => target.canEdit || target.budgetUsd !== null)) return null;

  const only = targets.length === 1 ? targets[0] : undefined;
  const label = targets.every((target) => target.budgetUsd === null)
    ? gt("Set a monthly budget")
    : only?.budgetUsd != null
      ? gt("Monthly budget: {amount}", { amount: formatUsd(only.budgetUsd, locale) })
      : gt("Monthly budgets");

  return (
    <>
      <InlineButton
        tone="muted"
        className="self-start text-xs"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {label}
      </InlineButton>
      {open ? <UsageBudgetDialog targets={targets} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function UsageBudgetDialog({
  targets,
  onClose,
}: {
  readonly targets: readonly UsageBudgetTarget[];
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [drafts, setDrafts] = useState<ReadonlyMap<EnvironmentId, number | null>>(new Map());
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const changes = targets.filter(
    (target) =>
      target.canEdit &&
      drafts.has(target.environmentId) &&
      drafts.get(target.environmentId) !== target.budgetUsd,
  );

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    const results = await Promise.all(
      changes.map((target) =>
        updateSettings({
          environmentId: target.environmentId,
          input: {
            patch: { usageMonthlyBudgetUsd: drafts.get(target.environmentId) ?? null },
          },
        }),
      ),
    );
    setSaving(false);
    if (results.every((result) => result._tag === "Success")) onClose();
    else setFailed(true);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Monthly budget</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Get a notification when this month’s estimated cost reaches 80% and 100% of your
                budget. Nothing is stopped.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-3">
              {targets.map((target) => {
                const id = `usage-budget-${target.environmentId}`;
                const draft = drafts.get(target.environmentId);
                return (
                  <div
                    key={target.environmentId}
                    className="flex items-center justify-between gap-4"
                  >
                    <Label htmlFor={id} className="min-w-0 truncate">
                      {target.label}
                    </Label>
                    <NumberField
                      id={id}
                      className="w-36 shrink-0"
                      size="sm"
                      min={1}
                      locale={locale}
                      format={USD_FORMAT}
                      value={draft === undefined ? target.budgetUsd : draft}
                      disabled={saving || !target.canEdit}
                      onValueChange={(value) =>
                        setDrafts((previous) => new Map(previous).set(target.environmentId, value))
                      }
                    >
                      <NumberFieldGroup>
                        <NumberFieldInput placeholder={gt("No budget")} />
                      </NumberFieldGroup>
                    </NumberField>
                  </div>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Costs are estimates at API prices, so a subscription can cost less. Leave it empty
                for no budget.
              </T>
            </p>
            {failed ? (
              <p role="alert" className="text-xs text-destructive">
                <T>Could not save. Try again.</T>
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={saving || changes.length === 0}>
              {saving ? gt("Saving…") : gt("Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
