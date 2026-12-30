import { AuthSettingsWriteScope, EnvironmentId } from "@kingscode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { UsageBudget } from "./UsageBudget";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");
const outdated = EnvironmentId.make("outdated");

const mocks = vi.hoisted(() => ({
  presentations: null as unknown,
  settings: null as unknown as (id: string) => unknown,
  session: null as unknown,
  update: vi.fn(),
}));

vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    get presentationsAtom() {
      return mocks.presentations;
    },
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { settingsValueAtom: (id: string) => mocks.settings(id), updateSettings: {} },
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => mocks.session },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.update }));

const settingsAtoms = new Map(
  [laptop, server, outdated].map((id) => [
    id as string,
    Atom.keepAlive(
      Atom.make<{ usageMonthlyBudgetUsd: number | null }>({
        usageMonthlyBudgetUsd: null,
      }),
    ),
  ]),
);
mocks.settings = (id) => settingsAtoms.get(id);
mocks.session = Atom.make(
  AsyncResult.success({ authenticated: true, permissions: [AuthSettingsWriteScope] }),
);
mocks.presentations = Atom.make(
  new Map(
    [laptop, server, outdated].map((id) => [
      id,
      {
        entry: { target: { label: id } },
        connection: { phase: "connected" },
        serverConfig: { environment: { capabilities: { usageBudget: id !== outdated } } },
      },
    ]),
  ),
);

type Update = {
  environmentId: string;
  input: { patch: { usageMonthlyBudgetUsd: number | null } };
};
const save = async ({ environmentId, input }: Update) => {
  appAtomRegistry.set(settingsAtoms.get(environmentId)!, input.patch as never);
  return { _tag: "Success" };
};
const setBudget = (id: string, usageMonthlyBudgetUsd: number | null) =>
  appAtomRegistry.set(settingsAtoms.get(id)!, { usageMonthlyBudgetUsd });

const show = (...ids: EnvironmentId[]) =>
  render(
    <AppAtomRegistryProvider>
      <UsageBudget environmentIds={new Set(ids)} />
    </AppAtomRegistryProvider>,
  );
const button = (name: string) => page.getByRole("button", { name, exact: true });
const field = (name: string) => page.getByRole("textbox", { name, exact: true });

beforeEach(() => {
  mocks.update.mockReset().mockImplementation(save);
  for (const id of settingsAtoms.keys()) setBudget(id, null);
});

it("retries only the environment that failed to save", async () => {
  await using _screen = await show(laptop, server, outdated);
  await userEvent.click(button("Set a monthly budget"));
  await expect.element(field("outdated")).not.toBeInTheDocument();
  await userEvent.fill(field("laptop"), "50");
  await userEvent.fill(field("server"), "20");
  mocks.update.mockImplementation(async (update: Update) =>
    update.environmentId === server ? { _tag: "Failure" } : save(update),
  );
  await userEvent.click(button("Save"));
  await expect.element(page.getByRole("alert")).toHaveTextContent("Could not save. Try again.");

  mocks.update.mockReset().mockImplementation(save);
  await userEvent.click(button("Save"));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(mocks.update.mock.calls).toEqual([
    [{ environmentId: server, input: { patch: { usageMonthlyBudgetUsd: 20 } } }],
  ]);
  await expect.element(button("Monthly budgets")).toBeVisible();
});

it("removes the budget when the field is emptied", async () => {
  setBudget(laptop, 50);
  await using _screen = await show(laptop);
  await userEvent.click(button("Monthly budget: $50.00"));
  await userEvent.clear(field("laptop"));
  await userEvent.click(button("Save"));
  await expect.element(button("Set a monthly budget")).toBeVisible();
  expect(mocks.update).toHaveBeenCalledWith({
    environmentId: laptop,
    input: { patch: { usageMonthlyBudgetUsd: null } },
  });
});

it("is hidden when no selected server watches a budget", async () => {
  await using screen = await show(outdated);
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});
