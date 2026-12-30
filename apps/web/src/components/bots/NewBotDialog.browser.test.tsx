import type { BotTemplate } from "@kingscode/protocol";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { NewBotDialog } from "./NewBotDialog";

const template = {
  id: "ci",
  name: "CI watch",
  category: "coding",
  summary: "Reads failing checks",
  avatar: { style: "kingsbot", color: "#2f5daa", seed: 1 },
  wakesOn: "When checks fail",
  skillNames: [],
  schedules: [],
  eventTriggers: [],
} as unknown as BotTemplate;

vi.mock("./useBots", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useBots")>()),
  listBotTemplates: () => Promise.resolve([template]),
}));

beforeEach(() => {
  // The still picture is enough here, and needs no graphics card.
  localStorage.setItem("kingscode:bots:motion", JSON.stringify("reduced"));
  return () => localStorage.removeItem("kingscode:bots:motion");
});

it("goes back from the template it opened at, to the first question", async () => {
  await using screen = await render(
    <NewBotDialog open initialTemplateId="ci" onOpenChange={() => undefined} />,
  );
  await expect.element(screen.getByRole("textbox", { name: "Name" })).toHaveValue("CI watch");
  await userEvent.click(screen.getByRole("button", { name: "Back" }));
  const question = screen.getByRole("textbox", { name: "What should this knight do?" });
  await expect.element(question).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Start from a template" }));
  await expect.element(screen.getByRole("button", { name: /CI watch/ })).toBeVisible();
  await expect.element(question).toBeVisible();
});

it("reads the job and its timing, and refuses to see only some workspaces when none is chosen", async () => {
  await using screen = await render(<NewBotDialog open onOpenChange={() => undefined} />);
  const question = screen.getByRole("textbox", { name: "What should this knight do?" });
  await userEvent.fill(question, "Check the build every weekday at 8:30");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("button", { name: /^Job Check the build/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^When Weekdays at 08:30/ })).toBeVisible();
  const send = screen.getByRole("button", { name: "Send to the table" });
  await expect.element(send).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: /^Limits/ }));
  await userEvent.click(screen.getByRole("button", { name: "Only some" }));
  await expect.element(send).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Every workspace" }));
  await expect.element(send).toBeEnabled();
});
