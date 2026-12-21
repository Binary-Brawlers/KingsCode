// KingsCode Cloud settings helpers, kept free of React for tests.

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
