import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const lingoql = vi.hoisted(() => ({
  connected: false,
  connect: vi.fn(),
  disconnect: vi.fn(),
  refresh: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { connected: lingoql.connected },
    error: null,
    refresh: lingoql.refresh,
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.connectLingoql ? lingoql.connect : lingoql.disconnect) as never,
  };
});
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({ environment: { environmentId: "environment" } })) as never,
}));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => lingoql.navigate) as never,
}));

import { useComposerDraftStore } from "../../composerDraftStore";
import { ThreadDeployButton } from "../chat/ThreadDeployButton";
import { DeploymentsSettingsPanel } from "./DeploymentsSettings";

const environmentId = EnvironmentId.make("environment");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

beforeEach(() => {
  vi.clearAllMocks();
  lingoql.connected = false;
});

it("connects with a pasted key and clears the field", async () => {
  lingoql.connect.mockResolvedValue(AsyncResult.success({ connected: true }));
  await using _screen = await render(<DeploymentsSettingsPanel />);

  const connect = page.getByRole("button", { name: "Connect", exact: true });
  await expect.element(connect).toBeDisabled();
  const field = page.getByLabelText("LingoQL API key");
  await expect.element(field).toHaveAttribute("type", "password");
  await field.fill(" lql_key ");
  await connect.click();

  expect(lingoql.connect).toHaveBeenCalledWith({ environmentId, input: { apiKey: "lql_key" } });
  await expect.element(field).toHaveValue("");
  expect(lingoql.refresh).toHaveBeenCalled();
});

it("offers only Disconnect once connected", async () => {
  lingoql.connected = true;
  lingoql.disconnect.mockResolvedValue(AsyncResult.success({ connected: false }));
  await using _screen = await render(<DeploymentsSettingsPanel />);

  await expect.element(page.getByLabelText("LingoQL API key")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Disconnect" }).click();
  expect(lingoql.disconnect).toHaveBeenCalledWith({ environmentId, input: {} });
});

it("drafts the deployment after existing text, or opens the settings when not connected", async () => {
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
    expect(lingoql.navigate).toHaveBeenCalledWith({ to: "/settings/deployments" });
  }

  lingoql.connected = true;
  useComposerDraftStore.getState().setPrompt(threadRef, "Fix the title.");
  await using _screen = await render(button);
  const deploy = page.getByRole("button", { name: "Deploy to LingoQL" });
  await deploy.click();
  await deploy.click();

  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
    "Fix the title.\n\nDeploy this project to LingoQL and give me the public link.",
  );
  expect(focusComposer).toHaveBeenCalledTimes(2);
});
