/**
 * KingsCode Cloud, where users sign in to deploy projects. Mirrors the `Cloud*` types in
 * `crates/protocol/src/rpc.rs`. The session token stays on the server's machine and is never
 * part of these shapes, and neither are Cloud's own sign-in IDs: a sign-in is named by an
 * `attemptId` the daemon makes up.
 */
import * as Schema from "effect/Schema";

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

/** KingsCode Cloud refused, could not be reached, or the session could not be saved or deleted. */
export class CloudError extends Schema.TaggedError<CloudError>()("CloudError", {
  message: Schema.String,
}) {}
