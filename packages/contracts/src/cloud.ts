/**
 * KingsCode Cloud, where users sign in to deploy projects. Mirrors the `Cloud*` types in
 * `crates/protocol/src/rpc.rs`. The session token stays on the server's machine and is never
 * part of these shapes, and neither are Cloud's own sign-in IDs: a sign-in is named by an
 * `attemptId` the daemon makes up.
 */
import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";

export const CloudStatus = Schema.Struct({
  signedIn: Schema.Boolean,
  /** Where new apps go when the agent names no region; `null` means the agent asks. */
  defaultRegion: Schema.NullOr(Schema.String),
});
export type CloudStatus = typeof CloudStatus.Type;

/** One app's next 30-day renewal, charged from the wallet when it is due. */
export const CloudRenewal = Schema.Struct({
  label: Schema.String,
  /** When the paid period ends and the renewal is charged, as an RFC 3339 time. */
  periodEnd: Schema.String,
  priceMicros: Schema.Number,
  /** The balance pays for this renewal and every one due before it. */
  isCovered: Schema.Boolean,
});
export type CloudRenewal = typeof CloudRenewal.Type;

export const CloudAccount = Schema.Struct({
  email: Schema.NullOr(Schema.String),
  login: Schema.NullOr(Schema.String),
  plan: Schema.NullOr(Schema.String),
  /** Millionths of a US dollar, as Cloud keeps the wallet. */
  balanceMicros: Schema.Number,
  isSuspended: Schema.Boolean,
  /** Upcoming renewals of running apps, soonest first. */
  renewalsDue: Schema.Array(CloudRenewal),
  /** Static deploys made this month, and how many are free each month. */
  staticDeploys: Schema.Number,
  deployLimit: Schema.Number,
  features: Schema.optional(Schema.Array(Schema.String)),
});
export type CloudAccount = typeof CloudAccount.Type;

/** `null` when signed out. */
export const CloudAccountResult = Schema.NullOr(CloudAccount);
export type CloudAccountResult = typeof CloudAccountResult.Type;

/** AI wallet and spending in millionths of a dollar. */
export const CloudAiCredits = Schema.Struct({
  accountId: Schema.String,
  walletMicros: Schema.Number,
  balanceMicros: Schema.Number,
  spentTodayMicros: Schema.Number,
  dailyLimitMicros: Schema.Number,
  pendingMicros: Schema.Number,
  monthToDate: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      inputTokens: Schema.Number,
      outputTokens: Schema.Number,
      costMicros: Schema.Number,
    }),
  ),
  purchaseId: Schema.String,
});
export type CloudAiCredits = typeof CloudAiCredits.Type;

/** A confirmed wallet transfer, identified across retries. */
export const CloudBuyAiCreditsInput = Schema.Struct({
  accountId: Schema.String,
  amountMicros: Schema.Int,
  purchaseId: Schema.String,
});
export type CloudBuyAiCreditsInput = typeof CloudBuyAiCreditsInput.Type;

/** A zero limit pauses AI for the account. */
export const CloudSetAiDailyLimitInput = Schema.Struct({
  accountId: Schema.String,
  dailyLimitMicros: Schema.Int,
});
export type CloudSetAiDailyLimitInput = typeof CloudSetAiDailyLimitInput.Type;

/** A region apps can run in, for the default-region choice. */
export const CloudRegion = Schema.Struct({ code: Schema.String, name: Schema.String });
export type CloudRegion = typeof CloudRegion.Type;

export const CloudRegionsResult = Schema.Array(CloudRegion);
export type CloudRegionsResult = typeof CloudRegionsResult.Type;

export const CloudGithubSignIn = Schema.Struct({
  attemptId: Schema.String,
  /** What the user types on GitHub's device page. */
  userCode: Schema.String,
  verificationUri: Schema.String,
  intervalSeconds: Schema.Number,
  expiresInSeconds: Schema.Number,
});
export type CloudGithubSignIn = typeof CloudGithubSignIn.Type;

export const CloudSignInEmailInput = Schema.Struct({ email: Schema.String });
export type CloudSignInEmailInput = typeof CloudSignInEmailInput.Type;

export const CloudEmailSignIn = Schema.Struct({
  attemptId: Schema.String,
  expiresInSeconds: Schema.Number,
});
export type CloudEmailSignIn = typeof CloudEmailSignIn.Type;

export const CloudAttemptInput = Schema.Struct({ attemptId: Schema.String });
export type CloudAttemptInput = typeof CloudAttemptInput.Type;

/** An emailed or authenticator code for a sign-in. */
export const CloudCodeInput = Schema.Struct({ attemptId: Schema.String, code: Schema.String });
export type CloudCodeInput = typeof CloudCodeInput.Type;

/** Where a sign-in stands. `two_factor_required` carries the attempt for the authenticator code. */
export const CloudSignInResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending"), intervalSeconds: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("signed_in") }),
  Schema.Struct({ status: Schema.Literal("two_factor_required"), attemptId: Schema.String }),
  Schema.Struct({ status: Schema.Literal("failed"), message: Schema.String }),
]);
export type CloudSignInResult = typeof CloudSignInResult.Type;

/** The naira amount to add, in kobo: ₦2,000 to ₦500,000. */
export const CloudTopUpInput = Schema.Struct({ amountKobo: Schema.Number });
export type CloudTopUpInput = typeof CloudTopUpInput.Type;

/** The checkout page to pay at, and what it charges including the card fee. */
export const CloudTopUp = Schema.Struct({
  reference: Schema.String,
  checkoutUrl: Schema.String,
  totalKobo: Schema.Number,
  usdMicros: Schema.Number,
});
export type CloudTopUp = typeof CloudTopUp.Type;

export const CloudSetDefaultRegionInput = Schema.Struct({ region: Schema.NullOr(Schema.String) });
export type CloudSetDefaultRegionInput = typeof CloudSetDefaultRegionInput.Type;

/** One running part of a Cloud app, such as its server or its database. */
export const CloudAppService = Schema.Struct({
  serviceTag: Schema.String,
  name: Schema.String,
  serviceType: Schema.String,
  isRunning: Schema.Boolean,
  region: Schema.String,
  /** The public HTTPS address, the user's chosen one when there is one; `null` for a database. */
  url: Schema.NullOr(Schema.String),
  /** When the paid period ends, as an RFC 3339 time. */
  periodEnd: Schema.NullOr(Schema.String),
});
export type CloudAppService = typeof CloudAppService.Type;

/** An app of the signed-in account, with the project folders here that deploy to it. */
export const CloudApp = Schema.Struct({
  appId: Schema.String,
  name: Schema.String,
  isStatic: Schema.Boolean,
  /** `directory` is relative to the project root, `.` for the root itself. */
  linkedFolders: Schema.Array(Schema.Struct({ projectId: ProjectId, directory: Schema.String })),
  services: Schema.Array(CloudAppService),
});
export type CloudApp = typeof CloudApp.Type;

/** Empty when signed out. */
export const CloudAppsResult = Schema.Array(CloudApp);
export type CloudAppsResult = typeof CloudAppsResult.Type;

export const CloudAppLogsInput = Schema.Struct({ serviceTag: Schema.String });
export type CloudAppLogsInput = typeof CloudAppLogsInput.Type;

/** The newest log lines, oldest of them first. */
export const CloudAppLogs = Schema.Struct({ text: Schema.String });
export type CloudAppLogs = typeof CloudAppLogs.Type;

export const CloudAppDeploymentsInput = Schema.Struct({ appId: Schema.String });
export type CloudAppDeploymentsInput = typeof CloudAppDeploymentsInput.Type;

export const CloudAppDeployment = Schema.Struct({
  id: Schema.String,
  /** Cloud's own word: `DEPLOYED`, `DEPLOYING`, `FAILED` or `CANCELLED`. */
  status: Schema.String,
  startedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
  isRollback: Schema.Boolean,
});
export type CloudAppDeployment = typeof CloudAppDeployment.Type;

/** The first page, newest first. */
export const CloudAppDeploymentsResult = Schema.Array(CloudAppDeployment);
export type CloudAppDeploymentsResult = typeof CloudAppDeploymentsResult.Type;

/** Something the user can do to a deployed app. Cloud may charge for either. */
export const CloudAppAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("restart"), serviceTag: Schema.String }),
  Schema.Struct({ type: Schema.Literal("rollback"), deploymentId: Schema.String }),
]);
export type CloudAppAction = typeof CloudAppAction.Type;

export const CloudQuoteAppActionInput = Schema.Struct({ action: CloudAppAction });
export type CloudQuoteAppActionInput = typeof CloudQuoteAppActionInput.Type;

/** What an action would cost, to show before running it. */
export const CloudAppActionQuote = Schema.Struct({
  /** Names the sign-in the price is for; send it back unchanged to run the action. */
  sessionId: Schema.Number,
  priceMicros: Schema.Number,
  /** `per_30_days`, `per_deploy`, `once` or `free`. */
  unit: Schema.String,
  balanceMicros: Schema.Number,
  description: Schema.NullOr(Schema.String),
});
export type CloudAppActionQuote = typeof CloudAppActionQuote.Type;

/** An action with the `sessionId` and `priceMicros` of the quote the user accepted for it. */
export const CloudRunAppActionInput = Schema.Struct({
  action: CloudAppAction,
  sessionId: Schema.Int,
  maxChargeMicros: Schema.Int,
});
export type CloudRunAppActionInput = typeof CloudRunAppActionInput.Type;

/** The app a project folder deploys to from now on. */
export const CloudLinkAppInput = Schema.Struct({
  projectId: ProjectId,
  directory: Schema.String,
  /** The app the user saw the folder linked to. Another one is refused, not replaced. */
  replacedAppId: Schema.NullOr(Schema.String),
  appId: Schema.String,
  appName: Schema.String,
});
export type CloudLinkAppInput = typeof CloudLinkAppInput.Type;

export const CloudUnlinkAppInput = Schema.Struct({
  projectId: ProjectId,
  directory: Schema.String,
  appId: Schema.String,
});
export type CloudUnlinkAppInput = typeof CloudUnlinkAppInput.Type;

/** KingsCode Cloud refused, could not be reached, or the session could not be saved or deleted. */
export class CloudError extends Schema.TaggedError<CloudError>()("CloudError", {
  message: Schema.String,
}) {}
