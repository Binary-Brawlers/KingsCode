import { EnvironmentId, ThreadId } from "@kingscode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const cloud = vi.hoisted(() => ({
  signedIn: false,
  purchaseId: "first",
  refresh: vi.fn(),
  navigate: vi.fn(),
  openExternal: vi.fn(),
  commands: {
    refreshProviders: vi.fn(),
    buy: vi.fn(),
    setLimit: vi.fn(),
    signOut: vi.fn(),
    signInGithub: vi.fn(),
    poll: vi.fn(),
    signInEmail: vi.fn(),
    verifyEmail: vi.fn(),
    verifyTwoFactor: vi.fn(),
    topUp: vi.fn(),
    setDefaultRegion: vi.fn(),
  },
}));

const account = {
  features: [] as string[],
  email: "ada@example.com",
  login: "ada",
  plan: "payg",
  balanceMicros: 12_400_000,
  isSuspended: false,
  renewalsDue: [
    { label: "shop", periodEnd: "2027-01-05T12:00:00Z", priceMicros: 5_000_000, isCovered: true },
    // Noon on the reader's own calendar, so "Jan 20" shows in every time zone.
    {
      label: "api",
      periodEnd: new Date(2027, 0, 20, 12).toISOString(),
      priceMicros: 9_000_000,
      isCovered: false,
    },
  ],
  staticDeploys: 4,
  deployLimit: 30,
};

const regions = [
  { code: "weur", name: "Western Europe" },
  { code: "use", name: "US East" },
];

// Queries and commands are named by markers, so the mocks below can tell them apart.
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      refreshProviders: "refreshProviders" as never,
      cloudAiCredits: (() => "credits") as never,
      cloudBuyAiCredits: "buy" as never,
      cloudSetAiDailyLimit: "setLimit" as never,
      cloudStatus: (() => "status") as never,
      cloudAccount: (() => "account") as never,
      cloudRegions: (() => "regions") as never,
      cloudSetDefaultRegion: "setDefaultRegion" as never,
      cloudSignOut: "signOut" as never,
      cloudSignInGithub: "signInGithub" as never,
      cloudPoll: "poll" as never,
      cloudSignInEmail: "signInEmail" as never,
      cloudVerifyEmail: "verifyEmail" as never,
      cloudVerifyTwoFactor: "verifyTwoFactor" as never,
      cloudTopUp: "topUp" as never,
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data:
      query === "credits"
        ? {
            accountId: "account",
            purchaseId: cloud.purchaseId,
            walletMicros: 12_400_000,
            balanceMicros: 0,
            pendingMicros: 0,
            spentTodayMicros: 0,
            dailyLimitMicros: 2_000_000,
            monthToDate: [],
          }
        : query === "status"
          ? { signedIn: cloud.signedIn, defaultRegion: null }
          : query === "regions"
            ? regions
            : cloud.signedIn
              ? account
              : null,
    isSuccess: true,
    error: null,
    refresh: cloud.refresh,
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: keyof typeof cloud.commands) => cloud.commands[command]) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ shell: { openExternal: cloud.openExternal } })) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({ environment: { environmentId: "environment" } })) as never,
}));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => cloud.navigate) as never,
}));

import { useComposerDraftStore } from "../../composerDraftStore";
import { ThreadDeployButton } from "../chat/ThreadDeployButton";
import { CloudAiCreditsSection } from "./CloudAiCreditsSection";
import { DeploymentsSettingsPanel } from "./DeploymentsSettings";

const environmentId = EnvironmentId.make("environment");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

beforeEach(() => {
  vi.clearAllMocks();
  cloud.signedIn = false;
  account.features = [];
  cloud.purchaseId = "first";
});

// The dialog is driven by keyboard: in tests, Base UI's inert layer takes clicks on its footer.
it("signs in by email, takes a retyped code, then an authenticator code", async () => {
  cloud.commands.signInEmail.mockResolvedValue(
    AsyncResult.success({ attemptId: "a1", expiresInSeconds: 600 }),
  );
  cloud.commands.verifyEmail
    .mockResolvedValueOnce(
      AsyncResult.success({ status: "failed", message: "That code is wrong." }),
    )
    .mockResolvedValueOnce(AsyncResult.success({ status: "two_factor_required", attemptId: "a2" }));
  cloud.commands.verifyTwoFactor.mockResolvedValue(AsyncResult.success({ status: "signed_in" }));
  await using _screen = await render(<DeploymentsSettingsPanel />);

  await expect.element(page.getByText("Not signed in")).toBeVisible();
  await page.getByRole("button", { name: "Sign in with email" }).click();
  await page.getByLabelText("Email address").fill(" ada@example.com ");
  await userEvent.keyboard("{Enter}");
  expect(cloud.commands.signInEmail).toHaveBeenCalledWith({
    environmentId,
    input: { email: "ada@example.com" },
  });

  const code = page.getByLabelText("Code sent to ada@example.com");
  await code.fill("000000");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("alert")).toHaveTextContent("That code is wrong.");
  await code.fill("123456");
  await userEvent.keyboard("{Enter}");
  expect(cloud.commands.verifyEmail).toHaveBeenLastCalledWith({
    environmentId,
    input: { attemptId: "a1", code: "123456" },
  });

  await page.getByLabelText("Authenticator code").fill("654321");
  await userEvent.keyboard("{Enter}");
  expect(cloud.commands.verifyTwoFactor).toHaveBeenCalledWith({
    environmentId,
    input: { attemptId: "a2", code: "654321" },
  });
  await expect.element(page.getByLabelText("Authenticator code")).not.toBeInTheDocument();
  expect(cloud.commands.refreshProviders).toHaveBeenCalledWith({
    environmentId,
    input: { refreshModels: true },
  });
  expect(cloud.refresh).toHaveBeenCalled();
});

it("shows GitHub's code, opens GitHub and waits for the sign-in there", async () => {
  cloud.commands.signInGithub.mockResolvedValue(
    AsyncResult.success({
      attemptId: "g1",
      userCode: "ABCD-1234",
      verificationUri: "https://github.com/login/device",
      intervalSeconds: 0,
      expiresInSeconds: 900,
    }),
  );
  // The first poll waits for the test, so the code can't vanish before it is checked.
  let answerFirstPoll: () => void = () => {};
  cloud.commands.poll
    .mockReturnValueOnce(
      new Promise((resolve) => {
        answerFirstPoll = () =>
          resolve(AsyncResult.success({ status: "pending", intervalSeconds: 0 }));
      }),
    )
    .mockResolvedValueOnce(AsyncResult.success({ status: "signed_in" }));
  await using _screen = await render(<DeploymentsSettingsPanel />);

  await page.getByRole("button", { name: "Sign in with GitHub" }).click();
  await expect.element(page.getByLabelText("GitHub sign-in code")).toHaveTextContent("ABCD-1234");
  expect(cloud.openExternal).toHaveBeenCalledWith("https://github.com/login/device");
  answerFirstPoll();
  await vi.waitFor(() => expect(cloud.commands.poll).toHaveBeenCalledTimes(2));
  expect(cloud.commands.poll).toHaveBeenCalledWith({ environmentId, input: { attemptId: "g1" } });
  await expect.element(page.getByLabelText("GitHub sign-in code")).not.toBeInTheDocument();
  expect(cloud.refresh).toHaveBeenCalled();
});

it("shows the balance and opens checkout for a top-up", async () => {
  cloud.signedIn = true;
  cloud.commands.topUp.mockResolvedValue(
    AsyncResult.success({
      reference: "t1",
      checkoutUrl: "https://checkout.example.com/pay/t1",
      totalKobo: 1_015_000,
      usdMicros: 6_250_000,
    }),
  );
  cloud.commands.signOut.mockResolvedValue(
    AsyncResult.success({ signedIn: false, defaultRegion: null }),
  );
  // In a browser the checkout tab is opened blank on the click and pointed at checkout later.
  const tab = { closed: false, opener: {} as unknown, location: { href: "" }, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockReturnValue(tab as never);
  await using _screen = await render(<DeploymentsSettingsPanel />);

  await expect.element(page.getByText("Signed in as ada@example.com")).toBeVisible();
  await expect.element(page.getByText("$12.40")).toBeVisible();
  await page.getByRole("button", { name: "Top up" }).click();

  const pay = page.getByRole("button", { name: "Continue to payment" });
  const amount = page.getByLabelText("Amount in naira");
  await amount.fill("1,500");
  await expect.element(pay).toBeDisabled();
  await page.getByRole("button", { name: "₦10,000" }).click();
  await expect.element(amount).toHaveValue("10000");
  await pay.click();
  expect(cloud.commands.topUp).toHaveBeenCalledWith({
    environmentId,
    input: { amountKobo: 1_000_000 },
  });
  expect(open).toHaveBeenCalledWith("about:blank", "_blank");
  await vi.waitFor(() => expect(tab.location.href).toBe("https://checkout.example.com/pay/t1"));
  expect(tab.opener).toBe(null);
  expect(cloud.openExternal).not.toHaveBeenCalled();
  open.mockRestore();

  await page.getByRole("button", { name: "Sign out" }).click();
  expect(cloud.commands.signOut).toHaveBeenCalledWith({ environmentId, input: {} });
});

it("ignores an email code checked after the dialog was cancelled", async () => {
  cloud.commands.signInEmail.mockResolvedValue(
    AsyncResult.success({ attemptId: "a1", expiresInSeconds: 600 }),
  );
  let finishVerify: (result: unknown) => void = () => {};
  cloud.commands.verifyEmail.mockReturnValueOnce(
    new Promise((resolve) => {
      finishVerify = resolve;
    }),
  );
  await using _screen = await render(<DeploymentsSettingsPanel />);

  await page.getByRole("button", { name: "Sign in with email" }).click();
  await page.getByLabelText("Email address").fill("ada@example.com");
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Code sent to ada@example.com").fill("123456");
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{Escape}");

  await page.getByRole("button", { name: "Sign in with email" }).click();
  const email = page.getByLabelText("Email address");
  await expect.element(email).toBeVisible();
  finishVerify(AsyncResult.success({ status: "signed_in" }));
  // The late sign-in refreshes the page but leaves the new dialog open.
  await vi.waitFor(() => expect(cloud.refresh).toHaveBeenCalled());
  await expect.element(email).toBeVisible();
});

it("keeps the checkout to retry when the desktop app can't open it", async () => {
  cloud.signedIn = true;
  // The desktop app opens checkout in the system browser.
  window.desktopBridge = {} as never;
  cloud.commands.topUp.mockResolvedValue(
    AsyncResult.success({
      reference: "t1",
      checkoutUrl: "https://checkout.example.com/pay/t1",
      totalKobo: 1_015_000,
      usdMicros: 6_250_000,
    }),
  );
  cloud.openExternal
    .mockRejectedValueOnce(new Error("No browser"))
    .mockResolvedValueOnce(undefined);
  await using _screen = await render(<DeploymentsSettingsPanel />);

  await page.getByRole("button", { name: "Top up" }).click();
  await page.getByRole("button", { name: "₦10,000" }).click();
  await page.getByRole("button", { name: "Continue to payment" }).click();
  const retry = page.getByRole("button", { name: "Open checkout page" });
  await expect.element(retry).toBeVisible();
  await retry.click();
  expect(cloud.openExternal).toHaveBeenLastCalledWith("https://checkout.example.com/pay/t1");
  expect(cloud.commands.topUp).toHaveBeenCalledTimes(1);
  await expect.element(page.getByLabelText("Amount in naira")).not.toBeInTheDocument();
  delete window.desktopBridge;
});

it("keeps the checkout to retry when the browser blocks the tab", async () => {
  cloud.signedIn = true;
  cloud.commands.topUp.mockResolvedValue(
    AsyncResult.success({
      reference: "t1",
      checkoutUrl: "https://checkout.example.com/pay/t1",
      totalKobo: 1_015_000,
      usdMicros: 6_250_000,
    }),
  );
  const tab = { closed: false, opener: {} as unknown, location: { href: "" }, close: vi.fn() };
  const open = vi
    .spyOn(window, "open")
    .mockReturnValueOnce(null)
    .mockReturnValueOnce(tab as never);
  await using _screen = await render(<DeploymentsSettingsPanel />);

  await page.getByRole("button", { name: "Top up" }).click();
  await page.getByRole("button", { name: "₦10,000" }).click();
  await page.getByRole("button", { name: "Continue to payment" }).click();
  const retry = page.getByRole("button", { name: "Open checkout page" });
  await expect.element(retry).toBeVisible();
  await retry.click();
  await vi.waitFor(() => expect(tab.location.href).toBe("https://checkout.example.com/pay/t1"));
  expect(cloud.commands.topUp).toHaveBeenCalledTimes(1);
  open.mockRestore();
});

it("warns about renewals the balance won't cover and saves a default region", async () => {
  cloud.signedIn = true;
  cloud.commands.setDefaultRegion.mockResolvedValue(
    AsyncResult.success({ signedIn: true, defaultRegion: "weur" }),
  );
  await using _screen = await render(<DeploymentsSettingsPanel />);

  await expect
    .element(page.getByText("Top up by Jan 20 to keep api running ($9.00)."))
    .toBeVisible();
  await expect.element(page.getByText("to keep shop running")).not.toBeInTheDocument();
  await expect.element(page.getByText("4 of 30 free static deploys this month")).toBeVisible();

  await page.getByRole("combobox", { name: "Default region" }).click();
  await page.getByRole("option", { name: "Western Europe (weur)" }).click();
  expect(cloud.commands.setDefaultRegion).toHaveBeenCalledWith({
    environmentId,
    input: { region: "weur" },
  });
  expect(cloud.refresh).toHaveBeenCalled();
});

it("drafts the deployment after existing text, or opens the settings when signed out", async () => {
  const focusComposer = vi.fn();
  const button = (
    <ThreadDeployButton
      environmentId={environmentId}
      composerTarget={threadRef}
      onComposerFocusRequest={focusComposer}
    />
  );
  {
    await using _screen = await render(button);
    await page.getByRole("button", { name: "Set up deployments" }).click();
    expect(cloud.navigate).toHaveBeenCalledWith({ to: "/settings/deployments" });
  }

  cloud.signedIn = true;
  useComposerDraftStore.getState().setPrompt(threadRef, "Fix the title.");
  await using _screen = await render(button);
  const deploy = page.getByRole("button", { name: "Deploy to KingsCode Cloud" });
  await deploy.click();
  await deploy.click();

  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
    "Fix the title.\n\nDeploy this project to KingsCode Cloud and give me the public link.",
  );
  expect(focusComposer).toHaveBeenCalledTimes(2);
});

it("directs signed-out users to Deployments and hides spending for ineligible accounts", async () => {
  {
    await using _screen = await render(<CloudAiCreditsSection environmentId={environmentId} />);
    await page.getByRole("button", { name: "Sign in to KingsCode Cloud" }).click();
    expect(cloud.navigate).toHaveBeenCalledWith({
      to: "/settings/deployments",
      search: { machine: environmentId },
    });
  }
  cloud.signedIn = true;
  await using _screen = await render(<CloudAiCreditsSection environmentId={environmentId} />);
  await expect.element(page.getByText("AI isn’t available on this account yet.")).toBeVisible();
  await expect.element(page.getByLabelText("Amount in USD")).not.toBeInTheDocument();
});

it("only transfers confirmed AI credits and retries with the original purchase id", async () => {
  cloud.signedIn = true;
  account.features = ["ai"];
  const first = Promise.withResolvers<AsyncResult.AsyncResult<never, Error>>();
  cloud.commands.buy.mockReturnValueOnce(first.promise).mockResolvedValue(AsyncResult.success({}));
  await using _screen = await render(<DeploymentsSettingsPanel />);
  const amount = page.getByLabelText("Amount in USD");
  await amount.fill("3.07");
  const buy = page.getByRole("button", { name: "Buy credits" });
  await buy.click();
  await expect
    .element(
      page.getByText(
        "Move $3.07 from your KingsCode Cloud wallet to AI credits? This purchase is not refundable.",
      ),
    )
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(amount).toBeVisible();
  expect(cloud.commands.buy).not.toHaveBeenCalled();
  await buy.click();
  const confirm = page.getByRole("button", { name: "Confirm", exact: true });
  await expect.element(confirm).toBeVisible();
  (confirm.element() as HTMLButtonElement).click();
  await expect.element(confirm).toBeDisabled();
  (confirm.element() as HTMLButtonElement).click();
  const request = {
    environmentId,
    input: { accountId: "account", amountMicros: 3_070_000, purchaseId: "first" },
  };
  expect(cloud.commands.buy).toHaveBeenCalledTimes(1);
  expect(cloud.commands.buy).toHaveBeenCalledWith(request);
  cloud.purchaseId = "fresh";
  first.resolve(AsyncResult.failure(Cause.fail(new Error("Try again"))));
  await expect.element(page.getByRole("alert")).toHaveTextContent("Try again");
  (confirm.element() as HTMLButtonElement).click();
  await expect.element(amount).toHaveValue("");
  expect(cloud.commands.buy).toHaveBeenCalledTimes(2);
  expect(cloud.commands.buy).toHaveBeenLastCalledWith(request);
});

it("requires a new confirmation and id after changing the amount", async () => {
  cloud.signedIn = true;
  account.features = ["ai"];
  cloud.commands.buy.mockResolvedValue(AsyncResult.success({}));
  await using _screen = await render(<CloudAiCreditsSection environmentId={environmentId} />);
  const amount = page.getByLabelText("Amount in USD");
  const buy = page.getByRole("button", { name: "Buy credits" });
  await amount.fill("2");
  await buy.click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await amount.fill("4");
  await expect.element(buy).toBeDisabled();
  expect(cloud.refresh).toHaveBeenCalled();
  cloud.purchaseId = "second";
  await amount.fill("4.50");
  await buy.click();
  expect(cloud.commands.buy).not.toHaveBeenCalled();
  const confirm = page.getByRole("button", { name: "Confirm", exact: true });
  await expect.element(confirm).toBeVisible();
  (confirm.element() as HTMLButtonElement).click();
  expect(cloud.commands.buy).toHaveBeenCalledWith({
    environmentId,
    input: { accountId: "account", amountMicros: 4_500_000, purchaseId: "second" },
  });
});
