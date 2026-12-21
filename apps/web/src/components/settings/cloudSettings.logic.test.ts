import { describe, expect, it } from "vite-plus/test";

import {
  accountLabel,
  formatKobo,
  formatRenewalDate,
  formatUsdMicros,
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
    expect(formatRenewalDate("2027-01-20T12:00:00Z")).toBe("Jan 20");
    expect(formatRenewalDate("soon")).toBe("soon");
  });
});
