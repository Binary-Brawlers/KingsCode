/**
 * Settings → Deployments: the KingsCode Cloud account that agents on the selected environment
 * deploy projects to. That environment's daemon signs in and keeps the session; this page never
 * sees it. Paying happens on Cloud's checkout page in the browser.
 */
import { AuthSettingsWriteScope, type EnvironmentId } from "@kingscode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { type FormEvent, useEffect, useEffectEvent, useRef, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { CloudAiCreditsSection } from "./CloudAiCreditsSection";
import { CloudAppsSection } from "./CloudAppsSection";
import { type CloudSignInMethod, CloudSignInDialog } from "./CloudSignInDialog";
import {
  ASK_FOR_REGION,
  CLOUD_DASHBOARD_URL,
  MAX_TOP_UP_NAIRA,
  MIN_TOP_UP_NAIRA,
  TOP_UP_PRESETS_NAIRA,
  accountLabel,
  canTopUp,
  claimCheckoutTab,
  formatKobo,
  formatRenewalDate,
  formatUsdMicros,
  isCloudSignedIn,
  topUpKobo,
  uncoveredRenewals,
} from "./cloudSettings.logic";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

export function DeploymentsSettingsPanel() {
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      {environment ? (
        <CloudConnection
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

function CloudConnection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const status = useEnvironmentQuery(serverEnvironment.cloudStatus({ environmentId, input: {} }));
  const account = useEnvironmentQuery(serverEnvironment.cloudAccount({ environmentId, input: {} }));
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.cloudSignOut, { reportFailure: false });
  const [signInMethod, setSignInMethod] = useState<CloudSignInMethod | null>(null);
  const [toppingUp, setToppingUp] = useState(false);
  const [pending, setPending] = useState(false);
  const isSignedIn = isCloudSignedIn(status, account);
  const signedInAccount = isSignedIn ? (account.data ?? null) : null;
  const isTopUpAllowed = canTopUp(signedInAccount, canChange);

  const refresh = () => {
    status.refresh();
    account.refresh();
  };
  const refreshSession = () => {
    refresh();
    void refreshProviders({ environmentId, input: { refreshModels: true } });
  };
  // Back from the checkout page or the dashboard: show the new balance, or a session revoked
  // there.
  const refreshOnReturn = useEffectEvent(() => {
    if (isSignedIn) refresh();
  });
  useEffect(() => {
    const onFocus = () => refreshOnReturn();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const signOutHere = async () => {
    setPending(true);
    const result = await signOut({ environmentId, input: {} });
    setPending(false);
    if (result._tag === "Success") {
      setToppingUp(false);
      refreshSession();
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not sign out of KingsCode Cloud"),
        description: error instanceof Error ? error.message : gt("An error occurred."),
      });
    }
  };

  const who = signedInAccount === null ? null : accountLabel(signedInAccount);
  const rowStatus =
    status.error ??
    (status.data === null
      ? null
      : !isSignedIn
        ? gt("Not signed in")
        : signedInAccount?.isSuspended
          ? gt("Suspended")
          : who === null
            ? gt("Signed in")
            : gt("Signed in as {who}", { who }));

  return (
    <>
      <SettingsSection id="deployments" title={gt("Where projects are deployed")}>
        <SettingsRow
          {...searchableSetting("kingscode-cloud")}
          description={gt(
            "Ask any agent to deploy a project and get a public kingscode.site link. Agents never see your sign-in, and anything that costs money shows you the price and asks first.",
          )}
          status={rowStatus}
          control={
            isSignedIn ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void ensureLocalApi().shell.openExternal(CLOUD_DASHBOARD_URL)}
                >
                  {gt("Open dashboard")}
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={pending || !canChange}
                  onClick={() => void signOutHere()}
                >
                  {gt("Sign out")}
                </Button>
              </div>
            ) : status.data === null ? null : (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="xs" disabled={!canChange} onClick={() => setSignInMethod("github")}>
                  {gt("Sign in with GitHub")}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canChange}
                  onClick={() => setSignInMethod("email")}
                >
                  {gt("Sign in with email")}
                </Button>
              </div>
            )
          }
        />
        {isSignedIn ? (
          <SettingsRow
            title={gt("Balance")}
            description={
              signedInAccount?.isSuspended
                ? gt("This account is suspended. Contact KingsCode Cloud support.")
                : gt(
                    "Apps with a server are charged from this balance, 30 days at a time. Top-ups are paid in naira and kept in dollars.",
                  )
            }
            status={
              account.error ??
              (signedInAccount === null ? null : formatUsdMicros(signedInAccount.balanceMicros))
            }
            control={
              toppingUp ? null : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!isTopUpAllowed}
                  onClick={() => setToppingUp(true)}
                >
                  {gt("Top up")}
                </Button>
              )
            }
          />
        ) : null}
        {isSignedIn && toppingUp ? (
          <TopUpRow
            environmentId={environmentId}
            canChange={isTopUpAllowed}
            onDone={() => setToppingUp(false)}
          />
        ) : null}
        {signedInAccount !== null && uncoveredRenewals(signedInAccount).length > 0 ? (
          <SettingsRow
            title={gt("Renewals")}
            description={
              <>
                {uncoveredRenewals(signedInAccount).map((renewal) => (
                  <span key={`${renewal.label}-${renewal.periodEnd}`} className="block">
                    {gt("Top up by {date} to keep {app} running ({price}).", {
                      date: formatRenewalDate(renewal.periodEnd),
                      app: renewal.label,
                      price: formatUsdMicros(renewal.priceMicros),
                    })}
                  </span>
                ))}
              </>
            }
          />
        ) : null}
        {signedInAccount !== null && signedInAccount.deployLimit > 0 ? (
          <SettingsRow
            title={gt("Static sites")}
            description={gt("Static sites deploy free up to the monthly limit.")}
            status={gt("{used} of {limit} free static deploys this month", {
              used: signedInAccount.staticDeploys,
              limit: signedInAccount.deployLimit,
            })}
          />
        ) : null}
        {isSignedIn && status.data ? (
          <DefaultRegionRow
            environmentId={environmentId}
            canChange={canChange}
            defaultRegion={status.data.defaultRegion}
            onChanged={() => status.refresh()}
          />
        ) : null}
        {signedInAccount?.features?.includes("ai") ? (
          <CloudAiCreditsSection environmentId={environmentId} onTopUp={() => setToppingUp(true)} />
        ) : null}
        <CloudSignInDialog
          environmentId={environmentId}
          method={signInMethod}
          onClose={() => setSignInMethod(null)}
          onSignedIn={() => {
            setSignInMethod(null);
            refreshSession();
            toastManager.add({ type: "success", title: gt("Signed in to KingsCode Cloud") });
          }}
          onLateSignIn={refreshSession}
        />
      </SettingsSection>
      {isSignedIn ? <CloudAppsSection environmentId={environmentId} canChange={canChange} /> : null}
    </>
  );
}

function DefaultRegionRow({
  environmentId,
  canChange,
  defaultRegion,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly canChange: boolean;
  readonly defaultRegion: string | null;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const regions = useEnvironmentQuery(serverEnvironment.cloudRegions({ environmentId, input: {} }));
  const setDefaultRegion = useAtomCommand(serverEnvironment.cloudSetDefaultRegion, {
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  const choices = regions.data ?? [];
  // A saved region Cloud no longer lists still shows, so the choice never looks lost.
  const labels: Record<string, string> = { [ASK_FOR_REGION]: gt("Ask each time") };
  if (defaultRegion !== null) labels[defaultRegion] = defaultRegion;
  for (const region of choices) labels[region.code] = `${region.name} (${region.code})`;

  const choose = async (value: string) => {
    setPending(true);
    const region = value === ASK_FOR_REGION ? null : value;
    const result = await setDefaultRegion({ environmentId, input: { region } });
    setPending(false);
    if (result._tag === "Success") {
      onChanged();
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not save the default region"),
        description: error instanceof Error ? error.message : gt("An error occurred."),
      });
    }
  };

  return (
    <SettingsRow
      title={gt("Default region")}
      description={gt(
        "Where agents put new apps. With no default, the agent asks which region to use.",
      )}
      status={regions.error}
      control={
        <Select
          value={defaultRegion ?? ASK_FOR_REGION}
          disabled={pending || !canChange}
          onValueChange={(value) => void choose(String(value))}
        >
          <SelectTrigger size="sm" aria-label={gt("Default region")}>
            <SelectValue>{(value: string) => labels[value] ?? value}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {Object.keys(labels).map((value) => (
              <SelectItem key={value} value={value}>
                {labels[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function TopUpRow({
  environmentId,
  canChange,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly canChange: boolean;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const topUp = useAtomCommand(serverEnvironment.cloudTopUp, { reportFailure: false });
  const [amount, setAmount] = useState("");
  const [pending, setPending] = useState(false);
  // A checkout Cloud started but the browser didn't open, kept so the user can try again.
  const [unopenedCheckout, setUnopenedCheckout] = useState<{
    readonly url: string;
    readonly totalKobo: number;
  } | null>(null);
  const kobo = topUpKobo(amount);

  // Cleared when the form closes (Cancel, sign-out, a suspension), so a top-up answered after
  // that opens no checkout.
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  /** Claims a place for the checkout page. Call it in the click handler, before any await. */
  const claimTab = () =>
    claimCheckoutTab(
      window.desktopBridge
        ? { kind: "desktop", openExternal: (url) => ensureLocalApi().shell.openExternal(url) }
        : { kind: "browser", open: () => window.open("about:blank", "_blank") },
    );

  const showCheckout = async (
    tab: ReturnType<typeof claimCheckoutTab>,
    checkout: { readonly url: string; readonly totalKobo: number },
  ) => {
    const outcome = await tab.show(checkout.url);
    if (!outcome.opened) {
      setUnopenedCheckout(checkout);
      toastManager.add({
        type: "error",
        title: gt("Could not open the checkout page"),
        description:
          outcome.message ??
          gt("Your browser may have blocked it. Allow pop-ups for KingsCode, then try again."),
      });
      return;
    }
    toastManager.add({
      type: "info",
      title: gt("Finish paying in your browser"),
      description: gt("{total} including the card fee. Your balance updates once it's paid.", {
        total: formatKobo(checkout.totalKobo),
      }),
    });
    onDone();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (kobo === null) return;
    const tab = claimTab();
    setPending(true);
    const result = await topUp({ environmentId, input: { amountKobo: kobo } });
    if (!active.current) {
      tab.cancel();
      return;
    }
    if (result._tag === "Success") {
      await showCheckout(tab, { url: result.value.checkoutUrl, totalKobo: result.value.totalKobo });
      if (active.current) setPending(false);
      return;
    }
    tab.cancel();
    setPending(false);
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not start the top-up"),
        description: error instanceof Error ? error.message : gt("An error occurred."),
      });
    }
  };

  return (
    <SettingsRow
      title={gt("Top up")}
      description={gt("Between ₦{min} and ₦{max}. The card fee is added at checkout.", {
        min: MIN_TOP_UP_NAIRA.toLocaleString("en-US"),
        max: MAX_TOP_UP_NAIRA.toLocaleString("en-US"),
      })}
      control={
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => void submit(event)}
        >
          {TOP_UP_PRESETS_NAIRA.map((naira) => (
            <Button
              key={naira}
              type="button"
              size="xs"
              variant="ghost"
              disabled={pending || !canChange || unopenedCheckout !== null}
              onClick={() => setAmount(String(naira))}
            >
              {`₦${naira.toLocaleString("en-US")}`}
            </Button>
          ))}
          <Input
            aria-label={gt("Amount in naira")}
            className="w-28"
            inputMode="numeric"
            placeholder="₦10,000"
            value={amount}
            disabled={pending || !canChange || unopenedCheckout !== null}
            onChange={(event) => setAmount(event.target.value)}
          />
          {unopenedCheckout === null ? (
            <Button type="submit" size="xs" disabled={pending || !canChange || kobo === null}>
              {pending ? gt("Starting…") : gt("Continue to payment")}
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              disabled={pending || !canChange}
              onClick={() => void showCheckout(claimTab(), unopenedCheckout)}
            >
              {gt("Open checkout page")}
            </Button>
          )}
          <Button type="button" size="xs" variant="ghost" disabled={pending} onClick={onDone}>
            {gt("Cancel")}
          </Button>
        </form>
      }
    />
  );
}
