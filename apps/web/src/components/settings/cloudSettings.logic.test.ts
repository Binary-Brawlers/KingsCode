import { describe, expect, it } from "vite-plus/test";

import {
  accountLabel,
  canTopUp,
  formatKobo,
  formatRenewalDate,
  formatUsdMicros,
  isCloudSignedIn,
  topUpKobo,
  uncoveredRenewals,
} from "./cloudSettings.logic";

describe("topUpKobo", () => {
  it("reads whole naira amounts the way people type them", () => {
    expect(topUpKobo("10000")).toBe(1_000_000);
    expect(topUpKobo(" ₦10,000 ")).toBe(1_000_000);
    expect(topUpKobo("2000")).toBe(200_000);
    expect(topUpKobo("500,000")).toBe(50_000_000);
  });

  it("refuses amounts KingsCode Cloud would refuse", () => {
    expect(topUpKobo("1999")).toBe(null);
    expect(topUpKobo("500001")).toBe(null);
    expect(topUpKobo("2500.50")).toBe(null);
    expect(topUpKobo("-5000")).toBe(null);
    expect(topUpKobo("")).toBe(null);
    expect(topUpKobo("ten thousand")).toBe(null);
  });
});

describe("money and names", () => {
  it("shows the wallet in dollars and top-ups in naira", () => {
    expect(formatUsdMicros(12_400_000)).toBe("$12.40");
    expect(formatUsdMicros(0)).toBe("$0.00");
    expect(formatKobo(1_015_000)).toBe("₦10,150");
  });

  it("names the account by email, else by GitHub login", () => {
    expect(accountLabel({ email: "ada@example.com", login: "ada" })).toBe("ada@example.com");
    expect(accountLabel({ email: null, login: "ada" })).toBe("@ada");
    expect(accountLabel({ email: null, login: null })).toBe(null);
  });
});

describe("renewals", () => {
  it("lists only the renewals the balance won't cover, in their order", () => {
    const renewalsDue = [
      { label: "shop", isCovered: true },
      { label: "api", isCovered: false },
      { label: "jobs", isCovered: false },
    ];
    expect(uncoveredRenewals({ renewalsDue }).map((renewal) => renewal.label)).toEqual([
      "api",
      "jobs",
    ]);
  });

  it("shows the renewal day, or the raw text when it can't be read", () => {
    // Noon on the reader's own calendar, so the day is the same in every time zone.
    expect(formatRenewalDate(new Date(2027, 0, 20, 12).toISOString())).toBe("Jan 20");
    expect(formatRenewalDate("soon")).toBe("soon");
  });
});

describe("isCloudSignedIn", () => {
  const signedInStatus = { data: { signedIn: true }, dataUpdatedAt: 100 };
  const accountAnswer = (data: unknown, dataUpdatedAt: number) => ({
    isSuccess: true,
    data,
    dataUpdatedAt,
  });
  const loadedAccount = accountAnswer({ email: "ada@example.com" }, 101);

  it("follows the status while the account agrees or hasn't answered", () => {
    const notAnswered = { isSuccess: false, data: null, dataUpdatedAt: 0 };
    expect(isCloudSignedIn(signedInStatus, loadedAccount)).toBe(true);
    expect(isCloudSignedIn(signedInStatus, notAnswered)).toBe(true);
    expect(isCloudSignedIn({ data: { signedIn: false }, dataUpdatedAt: 100 }, loadedAccount)).toBe(
      false,
    );
    expect(isCloudSignedIn({ data: null, dataUpdatedAt: 0 }, loadedAccount)).toBe(false);
  });

  it("signs out when a newer account lookup found the session revoked", () => {
    expect(isCloudSignedIn(signedInStatus, accountAnswer(null, 101))).toBe(false);
  });

  it("keeps a fresh sign-in while the older empty account answer refreshes", () => {
    expect(isCloudSignedIn(signedInStatus, accountAnswer(null, 50))).toBe(true);
  });
});

describe("canTopUp", () => {
  it("needs a loaded, active account and permission to change settings", () => {
    expect(canTopUp({ isSuspended: false }, true)).toBe(true);
    expect(canTopUp(null, true)).toBe(false);
    expect(canTopUp({ isSuspended: true }, true)).toBe(false);
    expect(canTopUp({ isSuspended: false }, false)).toBe(false);
  });
});
