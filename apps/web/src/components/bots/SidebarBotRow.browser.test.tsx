import { beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { BotsSettingsPanel } from "../settings/BotsSettingsPanel";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarBotRow } from "./SidebarBotDock";

vi.mock("@kingscode/client/daemonBootstrap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@kingscode/client/daemonBootstrap")>()),
  isKingsCodeDaemonActive: () => true,
}));

vi.mock("./BotDirectory", () => ({
  useBotDirectory: () => ({
    bots: ["Atlas", "Nova", "Echo"].map((name, seed) => ({
      name,
      id: name,
      purpose: "",
      notifications: {
        taskComplete: seed === 0,
        needsYou: true,
        couldNotFinish: true,
        native: false,
        sound: false,
      },
      avatar: { style: "kingsbot", seed, color: "#0ea5e9" },
    })),
    summaries: new Map(),
    loaded: true,
    error: null,
    offline: false,
    nowMs: 0,
  }),
}));

beforeEach(() => {
  // Exercise the controls without starting a WebGL animation for each shortcut.
  localStorage.setItem("kingscode:bots:motion", JSON.stringify("reduced"));
  return () => {
    localStorage.removeItem("kingscode:bots:showSidebarBots");
    localStorage.removeItem("kingscode:bots:motion");
  };
});

it("gives the top three knights 72px pictures and fits a narrow sidebar", async () => {
  await using screen = await render(
    <SidebarProvider>
      <div style={{ width: 270 }} data-row>
        <SidebarBotRow />
      </div>
    </SidebarProvider>,
  );
  const row = screen.container.querySelector<HTMLElement>("[data-row]")!;
  const avatars = row.querySelectorAll<HTMLElement>("[data-knight]");
  expect(avatars).toHaveLength(3);
  for (const avatar of avatars) {
    expect(avatar.clientWidth).toBe(72);
    expect(avatar.clientHeight).toBe(72);
  }
  row.style.width = "192px";
  expect(row.scrollWidth).toBe(row.clientWidth);
  for (const avatar of avatars) {
    expect(avatar.clientWidth).toBeGreaterThan(40);
    expect(avatar.clientHeight).toBe(avatar.clientWidth);
  }
});

it("remembers hiding the shortcuts and keeps individual bot settings available", async () => {
  const ui = (
    <SidebarProvider>
      <SidebarBotRow />
      <BotsSettingsPanel />
    </SidebarProvider>
  );
  await using screen = await render(ui);
  const toggle = screen.getByRole("switch", { name: "Show knights above threads" });
  const shortcuts = screen.getByRole("list", { name: "Knights" });
  await expect.element(toggle).toBeChecked();
  await expect.element(shortcuts).toBeVisible();
  await userEvent.click(toggle);
  await expect.element(shortcuts).not.toBeInTheDocument();
  await screen.rerender(null);
  await screen.rerender(ui);
  await expect.element(toggle).not.toBeChecked();
  await expect.element(shortcuts).not.toBeInTheDocument();

  const completion = screen.getByRole("switch", { name: "When it finishes a job" });
  await expect.element(completion).toBeChecked();
  await userEvent.click(screen.getByRole("combobox", { name: "Knight", exact: true }));
  await userEvent.click(page.getByRole("option", { name: "Nova" }));
  await expect.element(completion).not.toBeChecked();
  await userEvent.click(toggle);
  await expect.element(shortcuts).toBeVisible();
});

it("keeps a profile draft between sections and resets it for a different bot", async () => {
  await using screen = await render(<BotsSettingsPanel />);
  const profile = screen.getByRole("button", { name: "Profile" });
  const name = screen.getByRole("textbox", { name: "Name", exact: true });
  await userEvent.click(profile);
  await name.fill("Draft");
  await userEvent.click(screen.getByRole("button", { name: "Notifications", exact: true }));
  await userEvent.click(profile);
  await expect.element(name).toHaveValue("Draft");
  await userEvent.click(screen.getByRole("combobox", { name: "Knight", exact: true }));
  await userEvent.click(page.getByRole("option", { name: "Nova" }));
  await expect.element(name).toHaveValue("Nova");
});
