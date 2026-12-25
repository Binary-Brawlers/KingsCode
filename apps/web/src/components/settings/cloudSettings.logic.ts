// KingsCode Cloud settings helpers, kept free of React for tests.

import type {
  CloudAiCredits,
  CloudApp,
  CloudAppActionQuote,
  CloudAppDeployment,
  CloudBuyAiCreditsInput,
  ProjectId,
} from "@kingscode/contracts";
import { msg } from "gt-react";
import { isWebUrl } from "../../browser/webUrl";
import { m, type MessageResolver } from "../../i18n/messages";

/** The smallest and largest single top-up in naira, as KingsCode Cloud accepts them. */
export const MIN_TOP_UP_NAIRA = 2_000;
export const MAX_TOP_UP_NAIRA = 500_000;
/** Amounts offered as one-click choices, as on the dashboard. */
export const TOP_UP_PRESETS_NAIRA = [5_000, 10_000, 20_000, 50_000] as const;

export const CLOUD_DASHBOARD_URL = "https://cloud.kingscode.dev";

/** A wallet amount in millionths of a dollar, as `$12.40`. */
export function formatUsdMicros(micros: number): string {
  const dollars = micros / 1_000_000;
  return dollars.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** An amount in kobo, as `₦10,150`. */
export function formatKobo(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/**
 * The top-up typed into the amount field, in kobo, or `null` when it is not a whole naira amount
 * KingsCode Cloud accepts. Commas and a leading ₦ are allowed, as people type them.
 */
export function topUpKobo(typed: string): number | null {
  const cleaned = typed.trim().replace(/^₦/, "").replaceAll(",", "").trim();
  if (!/^\d+$/.test(cleaned)) return null;
  const naira = Number(cleaned);
  if (naira < MIN_TOP_UP_NAIRA || naira > MAX_TOP_UP_NAIRA) return null;
  return naira * 100;
}

/** Who is signed in, as the settings row names them. */
export function accountLabel(account: {
  readonly email: string | null;
  readonly login: string | null;
}): string | null {
  return account.email ?? (account.login === null ? null : `@${account.login}`);
}

/** Renewals the balance won't cover, soonest first, as the settings page warns about them. */
export function uncoveredRenewals<Renewal extends { readonly isCovered: boolean }>(account: {
  readonly renewalsDue: ReadonlyArray<Renewal>;
}): Renewal[] {
  return account.renewalsDue.filter((renewal) => !renewal.isCovered);
}

/** A renewal date such as `Jan 20`, in the reader's time zone; the raw text if it can't be read. */
export function formatRenewalDate(periodEnd: string): string {
  const date = new Date(periodEnd);
  if (Number.isNaN(date.getTime())) return periodEnd;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/**
 * Whether the daemon is signed in, from its status and its account lookup. Status only checks the
 * saved session, while an account lookup that Cloud refuses forgets that session and answers
 * `null`; so an empty account answer newer than the status means signed out.
 */
export function isCloudSignedIn(
  status: { readonly data: { readonly signedIn: boolean } | null; readonly dataUpdatedAt: number },
  account: { readonly isSuccess: boolean; readonly data: unknown; readonly dataUpdatedAt: number },
): boolean {
  if (status.data?.signedIn !== true) return false;
  const isSignedOutByAccount =
    account.isSuccess && account.data === null && account.dataUpdatedAt >= status.dataUpdatedAt;
  return !isSignedOutByAccount;
}

/** Whether a top-up can start: the account has loaded, isn't suspended, and settings can change. */
export function canTopUp(
  account: { readonly isSuspended: boolean } | null,
  canChangeSettings: boolean,
): boolean {
  return canChangeSettings && account !== null && !account.isSuspended;
}

/** The default-region choice that leaves the region to the agent, which asks the user. */
export const ASK_FOR_REGION = "ask";

/** The part of a browser window a checkout needs. */
export interface CheckoutTab {
  readonly closed: boolean;
  opener: unknown;
  readonly location: { href: string };
  close(): void;
}

/** Where a checkout page opens: the desktop app's system browser, or a browser tab. */
export type CheckoutOpener =
  | { readonly kind: "desktop"; readonly openExternal: (url: string) => Promise<void> }
  | { readonly kind: "browser"; readonly open: () => CheckoutTab | null };

/** What became of a checkout page. `opened: false` keeps it so the user can try again. */
export type CheckoutOutcome =
  | { readonly opened: true }
  | { readonly opened: false; readonly message: string | null };

/**
 * A place for the checkout page, claimed in the click handler. Browsers only allow a new tab
 * from the click itself, so the tab is opened blank before the top-up request is awaited and
 * pointed at the checkout once Cloud answers. `show` reports a blocked tab instead of treating
 * it as opened; `cancel` closes it when the top-up fails or the form is gone.
 */
export function claimCheckoutTab(opener: CheckoutOpener): {
  readonly show: (url: string) => Promise<CheckoutOutcome>;
  readonly cancel: () => void;
} {
  if (opener.kind === "desktop") {
    return {
      show: async (url) => {
        try {
          await opener.openExternal(url);
          return { opened: true };
        } catch (error) {
          return { opened: false, message: error instanceof Error ? error.message : null };
        }
      },
      cancel: () => {},
    };
  }
  const tab = opener.open();
  return {
    show: async (url) => {
      if (tab === null || tab.closed) return { opened: false, message: null };
      if (!isWebUrl(url)) {
        tab.close();
        return { opened: false, message: null };
      }
      // Opened without `noopener` so a blocked tab can be told apart; cut the link here instead.
      tab.opener = null;
      tab.location.href = url;
      return { opened: true };
    },
    cancel: () => {
      if (tab !== null && !tab.closed) tab.close();
    },
  };
}

/** Parse decimal dollars without rounding fractional micros or accepting exponent notation. */
export function dailyLimitMicros(typed: string): number | null {
  const amount = typed.trim();
  if (!/^(?:\d+|\d*\.\d{1,6})$/.test(amount)) return null;
  const [dollars, fraction = ""] = amount.split(".");
  const micros = Number(dollars + fraction.padEnd(6, "0"));
  return Number.isSafeInteger(micros) ? micros : null;
}

/** Purchases must be whole cents, at least one dollar and covered by the wallet. */
export function purchaseAmountMicros(typed: string, walletMicros: number): number | null {
  const amount = dailyLimitMicros(typed);
  return amount !== null && amount >= 1_000_000 && amount % 10_000 === 0 && amount <= walletMicros
    ? amount
    : null;
}

/** A refresh issues a new id even if the previous purchase has an unknown outcome. */
export function confirmedPurchase(
  credits: Pick<CloudAiCredits, "accountId" | "purchaseId">,
  amountMicros: number,
  previous: CloudBuyAiCreditsInput | null,
): CloudBuyAiCreditsInput {
  if (previous?.accountId === credits.accountId && previous.amountMicros === amountMicros)
    return previous;
  return { accountId: credits.accountId, amountMicros, purchaseId: credits.purchaseId };
}

/** What a restart or rollback costs and the balance it comes from, for its confirmation. */
export function appActionPriceText(
  quote: Pick<CloudAppActionQuote, "priceMicros" | "unit" | "balanceMicros">,
  resolve: MessageResolver = m,
): string {
  const balance = formatUsdMicros(quote.balanceMicros);
  if (quote.priceMicros <= 0) {
    return resolve(msg("This is free. Your balance is {balance}.", { balance }));
  }
  // Every digit counts here: rounded to cents, a small charge would read as $0.00.
  const price = (quote.priceMicros / 1_000_000).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  return quote.unit === "per_30_days"
    ? resolve(
        msg(
          "This costs {price} for 30 days, charged now, and renews every 30 days. Your balance is {balance}.",
          { price, balance },
        ),
      )
    : resolve(
        msg("This costs {price}, charged now. Your balance is {balance}.", { price, balance }),
      );
}

/** The deployment visitors see now: the newest that succeeded. Expects newest first. */
export function liveDeploymentId(deployments: ReadonlyArray<CloudAppDeployment>): string | null {
  return deployments.find((deployment) => deployment.status === "DEPLOYED")?.id ?? null;
}

/** Whether every part of the app runs; an app without parts does not. */
export function isAppRunning(app: Pick<CloudApp, "services">): boolean {
  return app.services.length > 0 && app.services.every((service) => service.isRunning);
}

/** The app a folder deploys to, however the folder is typed: `./web/` is `web`, nothing the root. */
export function linkedAppForFolder(
  apps: ReadonlyArray<CloudApp>,
  projectId: ProjectId,
  typedDirectory: string,
): CloudApp | null {
  const directory =
    typedDirectory
      .trim()
      .split("/")
      .filter((folder) => folder !== "" && folder !== ".")
      .join("/") || ".";
  return (
    apps.find((app) =>
      app.linkedFolders.some(
        (folder) => folder.projectId === projectId && folder.directory === directory,
      ),
    ) ?? null
  );
}

/**
 * The folder a scratch chat works in, relative to the project all scratch chats share, or `null`
 * when it has none of its own yet.
 */
export function scratchChatFolder(
  workspaceRoot: string,
  worktreePath: string | null,
): string | null {
  const withSlashes = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
  const root = `${withSlashes(workspaceRoot)}/`;
  const folder = withSlashes(worktreePath ?? "");
  return folder.startsWith(root) ? folder.slice(root.length) : null;
}

/**
 * The deploy button's rows: one for each folder of the project that has an app. `chatFolder` limits
 * them to a scratch chat's own folder, and `directory` is then relative to it, as its agent sees it.
 */
export function linkedDeployTargets(
  apps: ReadonlyArray<CloudApp>,
  projectId: ProjectId,
  chatFolder = ".",
): Array<{ readonly app: CloudApp; readonly directory: string; readonly url: string | null }> {
  const directoryInChat = (directory: string) => {
    if (chatFolder === ".") return directory;
    if (directory === chatFolder) return ".";
    return directory.startsWith(`${chatFolder}/`) ? directory.slice(chatFolder.length + 1) : null;
  };
  return apps.flatMap((app) =>
    app.linkedFolders.flatMap((folder) => {
      const directory = folder.projectId === projectId ? directoryInChat(folder.directory) : null;
      if (directory === null) return [];
      const url = app.services.find((service) => service.url !== null)?.url ?? null;
      return [{ app, directory, url }];
    }),
  );
}

/**
 * The app a dashboard link names by app ID or service tag, and the project to fix it in.
 * `directories` are the project's folders that deploy to it.
 */
export function cloudFixTarget(
  apps: ReadonlyArray<CloudApp>,
  service: string,
): {
  readonly app: CloudApp;
  readonly project: {
    readonly id: ProjectId;
    readonly directories: ReadonlyArray<string>;
  } | null;
} | null {
  const app = apps.find(
    (candidate) =>
      candidate.appId === service ||
      candidate.services.some(({ serviceTag }) => serviceTag === service),
  );
  if (app === undefined) return null;
  const id = app.linkedFolders[0]?.projectId;
  if (id === undefined) return { app, project: null };
  const directories = app.linkedFolders
    .filter((folder) => folder.projectId === id)
    .map((folder) => folder.directory);
  return { app, project: { id, directories } };
}
