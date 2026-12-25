import { type CloudApp, ProjectId } from "@kingscode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  confirmedPurchase,
  dailyLimitMicros,
  purchaseAmountMicros,
  accountLabel,
  appActionPriceText,
  canTopUp,
  claimCheckoutTab,
  cloudFixTarget,
  formatKobo,
  formatRenewalDate,
  formatUsdMicros,
  isAppRunning,
  isCloudSignedIn,
  linkedAppForFolder,
  linkedDeployTargets,
  liveDeploymentId,
  scratchChatFolder,
  topUpKobo,
  uncoveredRenewals,
} from "./cloudSettings.logic";

describe("Cloud AI spending", () => {
  it("accepts exact cents within the wallet", () => {
    expect(purchaseAmountMicros("1.01", 1_010_000)).toBe(1_010_000);
    expect(purchaseAmountMicros("1", 1_000_000)).toBe(1_000_000);
    for (const value of ["0.99", "1.001", "1.02", "1e0", "-1", ""]) {
      expect(purchaseAmountMicros(value, 1_010_000)).toBeNull();
    }
  });
  it("allows a pause and rejects imprecise or unsafe limits", () => {
    expect(dailyLimitMicros("0")).toBe(0);
    expect(dailyLimitMicros(" 0.000001 ")).toBe(1);
    for (const value of ["", "-0.1", "0.1234567", "9007199255", "1e3"]) {
      expect(dailyLimitMicros(value)).toBeNull();
    }
  });
  it("keeps an id only for retries on the same account and amount", () => {
    const credits = { accountId: "a", purchaseId: "new" };
    const previous = { accountId: "a", purchaseId: "old", amountMicros: 1_000_000 };
    expect(confirmedPurchase(credits, 1_000_000, previous)).toBe(previous);
    expect(confirmedPurchase(credits, 2_000_000, previous).purchaseId).toBe("new");
    expect(confirmedPurchase({ ...credits, accountId: "b" }, 1_000_000, previous).purchaseId).toBe(
      "new",
    );
  });
});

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

describe("claimCheckoutTab", () => {
  const checkout = "https://checkout.example.com/pay/t1";
  const fakeTab = () => ({
    closed: false,
    opener: {} as unknown,
    location: { href: "about:blank" },
    close: vi.fn(),
  });

  it("points the tab opened on the click at checkout and cuts its link back", async () => {
    const tab = fakeTab();
    const open = vi.fn(() => tab);
    const claimed = claimCheckoutTab({ kind: "browser", open });
    // Opened at once, before Cloud answers, while the click still counts.
    expect(open).toHaveBeenCalledTimes(1);
    expect(tab.location.href).toBe("about:blank");

    expect(await claimed.show(checkout)).toEqual({ opened: true });
    expect(tab.location.href).toBe(checkout);
    expect(tab.opener).toBe(null);
  });

  it("reports a blocked or closed tab instead of treating it as opened", async () => {
    expect(await claimCheckoutTab({ kind: "browser", open: () => null }).show(checkout)).toEqual({
      opened: false,
      message: null,
    });
    const closed = { ...fakeTab(), closed: true };
    expect(await claimCheckoutTab({ kind: "browser", open: () => closed }).show(checkout)).toEqual({
      opened: false,
      message: null,
    });
  });

  it("closes the tab when the top-up fails or the address is not a web page", async () => {
    const cancelled = fakeTab();
    claimCheckoutTab({ kind: "browser", open: () => cancelled }).cancel();
    expect(cancelled.close).toHaveBeenCalled();

    const refused = fakeTab();
    const claimed = claimCheckoutTab({ kind: "browser", open: () => refused });
    expect(await claimed.show("javascript:alert(1)")).toEqual({ opened: false, message: null });
    expect(refused.close).toHaveBeenCalled();
    expect(refused.location.href).toBe("about:blank");
  });

  it("opens checkout through the desktop app and passes on why it could not", async () => {
    const openExternal = vi.fn(async () => {});
    expect(await claimCheckoutTab({ kind: "desktop", openExternal }).show(checkout)).toEqual({
      opened: true,
    });
    expect(openExternal).toHaveBeenCalledWith(checkout);

    const failing = vi.fn(async () => {
      throw new Error("Unable to open link.");
    });
    expect(
      await claimCheckoutTab({ kind: "desktop", openExternal: failing }).show(checkout),
    ).toEqual({ opened: false, message: "Unable to open link." });
  });
});

describe("Cloud apps", () => {
  const store = ProjectId.make("store");
  const service = {
    serviceTag: "db",
    name: "database",
    serviceType: "postgres",
    isRunning: true,
    region: "weur",
    url: null,
    periodEnd: null,
  };
  const app = (appId: string, directories: string[]): CloudApp => ({
    appId,
    name: appId,
    isStatic: false,
    linkedFolders: directories.map((directory) => ({ projectId: store, directory })),
    services: [service, { ...service, serviceTag: "api", url: `https://${appId}.example.com` }],
  });
  const apps = [app("shop", [".", "web"]), app("docs", ["docs"]), app("unlinked", [])];

  it("never shows a charge as free or rounded away", () => {
    const balanceMicros = 12_400_000;
    expect(appActionPriceText({ priceMicros: 0, unit: "free", balanceMicros })).toBe(
      "This is free. Your balance is $12.40.",
    );
    expect(appActionPriceText({ priceMicros: 1_500, unit: "once", balanceMicros })).toBe(
      "This costs $0.0015, charged now. Your balance is $12.40.",
    );
    expect(
      appActionPriceText({ priceMicros: 5_000_000, unit: "per_30_days", balanceMicros }),
    ).toContain("$5.00 for 30 days, charged now, and renews every 30 days.");
  });

  it("takes the newest successful deployment as the live one", () => {
    const deployment = (id: string, status: string) => ({
      id,
      status,
      startedAt: "2026-12-01T12:00:00Z",
      endedAt: null,
      isRollback: false,
    });
    expect(
      liveDeploymentId([
        deployment("4", "DEPLOYING"),
        deployment("3", "FAILED"),
        deployment("2", "DEPLOYED"),
        deployment("1", "DEPLOYED"),
      ]),
    ).toBe("2");
    expect(liveDeploymentId([deployment("1", "FAILED")])).toBe(null);
  });

  it("counts an app as running only when all its parts run", () => {
    expect(isAppRunning({ services: [service] })).toBe(true);
    expect(isAppRunning({ services: [service, { ...service, isRunning: false }] })).toBe(false);
    expect(isAppRunning({ services: [] })).toBe(false);
  });

  it("finds the app a typed folder is linked to", () => {
    expect(linkedAppForFolder(apps, store, "")?.appId).toBe("shop");
    expect(linkedAppForFolder(apps, store, " ./docs/ ")?.appId).toBe("docs");
    expect(linkedAppForFolder(apps, store, "docs/api")).toBe(null);
    expect(linkedAppForFolder(apps, ProjectId.make("other"), "")).toBe(null);
  });

  it("gives the deploy button one row per linked folder of the project", () => {
    expect(
      linkedDeployTargets(apps, store).map(({ app: { appId }, directory, url }) => [
        appId,
        directory,
        url,
      ]),
    ).toEqual([
      ["shop", ".", "https://shop.example.com"],
      ["shop", "web", "https://shop.example.com"],
      ["docs", "docs", "https://docs.example.com"],
    ]);
    expect(linkedDeployTargets(apps, ProjectId.make("other"))).toEqual([]);
  });

  it("shows a scratch chat only the apps of its own folder", () => {
    const linked = (appId: string, directory: string): CloudApp => ({
      appId,
      name: appId,
      isStatic: true,
      linkedFolders: [{ projectId: store, directory }],
      services: [],
    });
    const chats = [linked("one", "one"), linked("api", "one/api"), linked("other", "one-more")];
    const folder = scratchChatFolder("/home/ada/scratch/", "/home/ada/scratch/one");
    expect(folder).toBe("one");
    expect(
      linkedDeployTargets(chats, store, folder ?? "").map(({ app, directory }) => [
        app.appId,
        directory,
      ]),
    ).toEqual([
      ["one", "."],
      ["api", "api"],
    ]);
    expect(scratchChatFolder("C:\\scratch", "C:\\scratch\\one")).toBe("one");
    expect(scratchChatFolder("/home/ada/scratch", "/home/ada/scratch-2/one")).toBe(null);
    expect(scratchChatFolder("/home/ada/scratch", null)).toBe(null);
  });

  it("finds the project to fix a failed deployment in", () => {
    expect(cloudFixTarget(apps, "shop")?.project).toEqual({
      id: store,
      directories: [".", "web"],
    });
    expect(cloudFixTarget(apps, service.serviceTag)?.app.appId).toBe("shop");
    const unlinked = apps.map((app) => ({ ...app, linkedFolders: [] }));
    expect(cloudFixTarget(unlinked, "docs")?.project).toBe(null);
    expect(cloudFixTarget(apps, "someone-elses")).toBe(null);
  });
});
