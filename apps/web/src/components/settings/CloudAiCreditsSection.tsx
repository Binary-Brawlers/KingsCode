/** AI spending belongs to the Cloud account on the selected environment. */
import {
  AuthSettingsWriteScope,
  type CloudBuyAiCreditsInput,
  type EnvironmentId,
} from "@kingscode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  confirmedPurchase,
  dailyLimitMicros,
  formatUsdMicros,
  purchaseAmountMicros,
} from "./cloudSettings.logic";
import { SettingsRow } from "./settingsLayout";

/** Only eligible accounts query credits. Keep confirmed transfers independent of query refreshes. */
export function CloudAiCreditsSection({
  environmentId,
  onTopUp,
}: {
  readonly environmentId: EnvironmentId;
  readonly onTopUp?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const openDeployments = () =>
    void navigate({ to: "/settings/deployments", search: { machine: environmentId } });
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const account = useEnvironmentQuery(serverEnvironment.cloudAccount({ environmentId, input: {} }));
  const offered = account.data?.features?.includes("ai");
  const query = useEnvironmentQuery(
    offered ? serverEnvironment.cloudAiCredits({ environmentId, input: {} }) : null,
  );
  const buy = useAtomCommand(serverEnvironment.cloudBuyAiCredits, { reportFailure: false });
  const setLimit = useAtomCommand(serverEnvironment.cloudSetAiDailyLimit, { reportFailure: false });
  const [amount, setAmount] = useState("");
  // Kept with its account, so a draft never applies to one signed in later.
  const [limitDraft, setLimitDraft] = useState<{ accountId: string; text: string } | null>(null);
  const [purchase, setPurchase] = useState<CloudBuyAiCreditsInput | null>(null);
  const [isConfirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const [reservedId, setReservedId] = useState<string | null>(null);
  const refresh = useEffectEvent(() => {
    account.refresh();
    if (offered) query.refresh();
  });
  useEffect(() => {
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const credits = query.data;
  const title = gt("AI credits");
  if (account.error || query.error) {
    return <SettingsRow title={title} status={account.error ?? query.error} />;
  }
  if ((account.isSuccess && !account.data) || (query.isSuccess && !credits)) {
    return (
      <SettingsRow
        title={title}
        status={gt("Not signed in")}
        control={
          <Button size="xs" disabled={!canWrite} onClick={openDeployments}>
            {gt("Sign in to KingsCode Cloud")}
          </Button>
        }
      />
    );
  }
  if (account.data && !offered) {
    return (
      <SettingsRow title={title} description={gt("AI isn’t available on this account yet.")} />
    );
  }
  if (!credits) return <SettingsRow title={title} status={gt("Loading…")} />;

  const disabled = !canWrite || pending || account.data?.isSuspended === true;
  // A purchase whose reply was lost may already have left the wallet, so repeating it with the
  // same id must not depend on the wallet covering it again.
  const repeatedMicros =
    purchase?.accountId === credits.accountId && dailyLimitMicros(amount) === purchase.amountMicros
      ? purchase.amountMicros
      : null;
  const amountMicros = repeatedMicros ?? purchaseAmountMicros(amount, credits.walletMicros);
  const limitText =
    limitDraft?.accountId === credits.accountId
      ? limitDraft.text
      : String(credits.dailyLimitMicros / 1_000_000);
  const limitMicros = dailyLimitMicros(limitText);
  const confirmation = isConfirming && purchase?.accountId === credits.accountId ? purchase : null;
  // A confirmation reserves its id for that amount, even if the dialog is dismissed.
  const needsFreshId = !purchase && reservedId === credits.purchaseId;

  const submit = async (change: CloudBuyAiCreditsInput | number) => {
    if (disabled || submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError(null);
    const isPurchase = typeof change !== "number";
    const result = isPurchase
      ? await buy({ environmentId, input: change })
      : await setLimit({
          environmentId,
          input: { accountId: credits.accountId, dailyLimitMicros: change },
        });
    if (result._tag === "Success") {
      if (isPurchase) {
        setPurchase(null);
        setAmount("");
        setConfirming(false);
      } else {
        setLimitDraft(null);
      }
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt("An error occurred."));
    }
    submitting.current = false;
    setPending(false);
  };

  return (
    <>
      <SettingsRow
        title={title}
        status={formatUsdMicros(credits.balanceMicros)}
        description={gt("{held} held for running requests · {spent} spent today", {
          held: formatUsdMicros(credits.pendingMicros),
          // Cloud counts holds as spent until each request settles.
          spent: formatUsdMicros(Math.max(0, credits.spentTodayMicros - credits.pendingMicros)),
        })}
      />
      <SettingsRow
        title={gt("Daily limit (USD)")}
        description={gt("Resets at midnight UTC. Set to 0 to pause AI.")}
        control={
          <div className="flex items-center gap-2">
            <Input
              className="w-28"
              aria-label={gt("Daily limit (USD)")}
              inputMode="decimal"
              disabled={disabled}
              value={limitText}
              aria-invalid={limitMicros === null}
              onChange={(event) =>
                setLimitDraft({ accountId: credits.accountId, text: event.target.value })
              }
            />
            <Button
              size="xs"
              variant="outline"
              disabled={
                disabled || limitMicros === null || limitMicros === credits.dailyLimitMicros
              }
              onClick={() => {
                if (limitMicros !== null) void submit(limitMicros);
              }}
            >
              {gt("Save")}
            </Button>
          </div>
        }
      />
      {credits.monthToDate.length > 0 ? (
        <SettingsRow
          title={gt("Spend by model this month")}
          description={credits.monthToDate.map((row) => (
            <span key={row.model} className="block">
              {row.model} · {formatUsdMicros(row.costMicros)}
            </span>
          ))}
        />
      ) : null}
      <SettingsRow
        title={gt("Buy credits")}
        description={
          <>
            {gt("Wallet balance {balance} · $1 minimum, whole cents only", {
              balance: formatUsdMicros(credits.walletMicros),
            })}{" "}
            <button
              type="button"
              className="underline"
              disabled={disabled}
              onClick={onTopUp ?? openDeployments}
            >
              {gt("Top up")}
            </button>
          </>
        }
        control={
          <div className="flex items-center gap-2">
            <Input
              className="w-28"
              inputMode="decimal"
              aria-label={gt("Amount in USD")}
              disabled={disabled}
              value={amount}
              aria-invalid={amount !== "" && amountMicros === null}
              onChange={(event) => {
                setAmount(event.target.value);
                if (purchase && dailyLimitMicros(event.target.value) !== purchase.amountMicros) {
                  setPurchase(null);
                  if (credits.purchaseId === purchase.purchaseId) query.refresh();
                }
              }}
            />
            <Button
              size="xs"
              disabled={disabled || amountMicros === null || needsFreshId}
              onClick={() => {
                if (amountMicros === null || needsFreshId) return;
                const next = confirmedPurchase(credits, amountMicros, purchase);
                setPurchase(next);
                setReservedId(next.purchaseId);
                setConfirming(true);
                setError(null);
              }}
            >
              {gt("Buy credits")}
            </Button>
          </div>
        }
      />
      {!confirmation && error ? (
        <p role="alert" className="px-4 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Dialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!pending && !open) setConfirming(false);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>{gt("Buy credits")}</DialogTitle>
            <DialogDescription>
              {confirmation
                ? gt(
                    "Move {amount} from your KingsCode Cloud wallet to AI credits? This purchase is not refundable.",
                    { amount: formatUsdMicros(confirmation.amountMicros) },
                  )
                : null}
            </DialogDescription>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogHeader>
          <DialogFooter variant="bare">
            <Button variant="outline" disabled={pending} onClick={() => setConfirming(false)}>
              {gt("Cancel")}
            </Button>
            <Button
              disabled={disabled || amountMicros === null}
              onClick={() => {
                if (confirmation) void submit(confirmation);
              }}
            >
              {gt("Confirm")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
