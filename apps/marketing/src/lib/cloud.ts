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
const toCents = (dollars: number) => Math.ceil(dollars * 100 - 1e-6);

/**
 * Split a total in cents among its parts. Each part is rounded down, then the
 * cents left over go to the parts that lost the most, so they add up exactly.
 */
function shareCents(costs: readonly number[], total: number) {
  const cents = costs.map((cost) => Math.floor(cost * 100 + 1e-6));
  const lost = (i: number) => costs[i] * 100 - cents[i];
  const left = total - cents.reduce((sum, part) => sum + part, 0);
  for (const i of costs.map((_, i) => i).sort((a, b) => lost(b) - lost(a)).slice(0, left)) cents[i] += 1;
  return cents;
}

export function estimate({ region, memory, vcpu, storage, traffic }: AppSize) {
  const rate = REGIONS[region];
  const costs = [
    (memory / 256) * rate.memory,
    vcpu * VCPU,
    storage * rate.storage,
    (traffic / 10) * rate.traffic,
  ];
  const exact = costs.reduce((sum, cost) => sum + cost, 0);
  const total = toCents(exact);
  const parts = shareCents(costs, total);
  return {
    /** Each part to the cent. They always add up to the total. */
    parts: {
      memory: parts[0] / 100,
      vcpu: parts[1] / 100,
      storage: parts[2] / 100,
      traffic: parts[3] / 100,
    },
    total: total / 100,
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
    title: "You top up and deploy",
    detail: `₦10,000 becomes ${formatDollars(topUp)}. The app’s first 30 days cost ${formatDollars(price)}.`,
  },
  {
    day: 1,
    balance: topUp - price,
    title: "Nothing else is charged",
    detail: "The 30 days are already paid for.",
  },
  {
    day: 26,
    balance: topUp - price,
    title: "You get a reminder",
    detail: "We email you when your balance won’t cover the renewal in three days.",
  },
  {
    day: 27,
    balance: topUp - price + topUp,
    title: "You top up again",
    detail: "You add another ₦10,000.",
  },
  {
    day: 29,
    balance: topUp - price + topUp - price,
    title: "The app renews",
    detail: `${formatDollars(price)} pays for the next 30 days. It’s charged a day early, so the app stays online.`,
  },
];

export const walletAt = (day: number) => WALLET_MOMENTS.findLast((moment) => moment.day <= day)!;

export interface CloudQuestion {
  readonly emblem: "lock" | "coins" | "laptop" | "globe" | "sign";
  readonly question: string;
  readonly answer: string;
}

export const CLOUD_QUESTIONS: readonly CloudQuestion[] = [
  {
    emblem: "lock",
    question: "Can agents see my Cloud login?",
    answer:
      "No. They can ask to deploy, but they never see how you sign in.",
  },
  {
    emblem: "coins",
    question: "How do I pay?",
    answer:
      "Top up in naira by card, bank transfer or USSD, from ₦2,000 to ₦500,000 at a time. Your balance is kept in dollars at that day’s rate. The card fee is added at checkout.",
  },
  {
    emblem: "laptop",
    question: "Do I need the desktop app?",
    answer: "No. You can also deploy from a Git repository in the Cloud dashboard.",
  },
  {
    emblem: "globe",
    question: "Where do my apps run?",
    answer:
      "In Germany or New York. You choose for each app.",
  },
  {
    emblem: "sign",
    question: "What address will my project get?",
    answer:
      "One ending in kingscode.site.",
  },
];
