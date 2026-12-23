/**
 * KingsCode Cloud facts used on /cloud: links, plans, and the 30-day price of
 * an app with a server.
 *
 * PREVIEW PRICES. These rates reproduce the estimator at
 * cloud.kingscode.dev/plan on the date below. Cloud's own price list still
 * needs a sign-in, so replace them with a live fetch before the page ships.
 */

export const CLOUD_URL = "https://cloud.kingscode.dev";

export const PRICES_CHECKED = "22 December 2026";
/** Naira per US dollar behind the estimator's naira figure on that date. */
export const NAIRA_PER_DOLLAR = 1379;

export const REGIONS = {
  weur: { label: "Germany", memory: 1.8634, storage: 0.4204, traffic: 1.6175 },
  "us-east": { label: "New York", memory: 2.225, storage: 0.5927, traffic: 1.941 },
} as const;
export type RegionId = keyof typeof REGIONS;

/** Dollars per vCPU for 30 days; the same in both regions. */
const VCPU = 1.342;

export const SIZES = {
  memory: [256, 512, 1024, 2048, 4096, 8192],
  vcpu: [1, 2, 4, 8],
  storage: [1, 5, 10, 20, 50, 100],
  traffic: [10, 50, 100, 250, 500],
} as const;

export interface AppSize {
  readonly region: RegionId;
  /** MB of memory. */
  readonly memory: number;
  readonly vcpu: number;
  /** GB of storage. */
  readonly storage: number;
  /** GB sent to visitors. */
  readonly traffic: number;
}

export const STARTER: AppSize = { region: "weur", memory: 256, vcpu: 1, storage: 1, traffic: 10 };

/** Cloud rounds up to the cent, so a price is never understated. */
const toCents = (dollars: number) => Math.ceil(dollars * 100 - 1e-6) / 100;

export function estimate({ region, memory, vcpu, storage, traffic }: AppSize) {
  const rate = REGIONS[region];
  const memoryCost = (memory / 256) * rate.memory;
  const vcpuCost = vcpu * VCPU;
  const storageCost = storage * rate.storage;
  const trafficCost = (traffic / 10) * rate.traffic;
  const exact = memoryCost + vcpuCost + storageCost + trafficCost;
  return {
    /** Each part rounded up, as the dashboard lists them; they can add up to a cent or two more. */
    parts: {
      memory: toCents(memoryCost),
      vcpu: toCents(vcpuCost),
      storage: toCents(storageCost),
      traffic: toCents(trafficCost),
    },
    total: toCents(exact),
    /** Before rounding. The dashboard converts this figure to naira. */
    exact,
  };
}

export const formatDollars = (value: number) =>
  value.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** An approximate naira figure, to the nearest ten: `₦7,230`. */
export const formatNaira = (dollars: number) =>
  `₦${(Math.round((dollars * NAIRA_PER_DOLLAR) / 10) * 10).toLocaleString("en-US")}`;

export const formatMemory = (mb: number) => (mb < 1024 ? `${mb} MB` : `${mb / 1024} GB`);

export const PRO_PRICE = { monthly: 10, yearly: 100 } as const;

/** One 30-day period of a starter app, as the wallet sees it. */
export const WALLET_TOP_UP_NAIRA = 10_000;
const topUp = Math.floor((WALLET_TOP_UP_NAIRA / NAIRA_PER_DOLLAR) * 100) / 100;
const price = estimate(STARTER).total;

export interface WalletMoment {
  readonly day: number;
  readonly balance: number;
  readonly title: string;
  readonly detail: string;
}

// Paid services renew 24 hours before the period ends. Reminders go out three
// days and one day before a renewal the wallet can't cover.
export const WALLET_MOMENTS: readonly WalletMoment[] = [
  {
    day: 0,
    balance: topUp - price,
    title: "You top up and deploy.",
    detail: `₦10,000 becomes ${formatDollars(topUp)}. The app’s first 30 days take ${formatDollars(price)}, and that’s it for the month.`,
  },
  {
    day: 1,
    balance: topUp - price,
    title: "Nothing else is charged.",
    detail: "The 30 days are already paid for, so the balance stays where it is.",
  },
  {
    day: 26,
    balance: topUp - price,
    title: "You get a reminder.",
    detail: "The next renewal is three days away and the wallet can’t cover it, so we email you.",
  },
  {
    day: 27,
    balance: topUp - price + topUp,
    title: "You top up again.",
    detail: `Another ₦10,000 brings the balance to ${formatDollars(topUp - price + topUp)}.`,
  },
  {
    day: 29,
    balance: topUp - price + topUp - price,
    title: "The app renews.",
    detail: `${formatDollars(price)} covers the next 30 days. It’s taken a day early, so the app stays up.`,
  },
];

export const walletAt = (day: number) => WALLET_MOMENTS.findLast((moment) => moment.day <= day)!;
