import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "../../index.css";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarBotRow } from "./SidebarBotDock";

vi.mock("./BotDirectory", () => ({
  useBotDirectory: () => ({
    bots: ["Atlas", "Nova", "Echo"].map((name, seed) => ({
      name,
      id: name,
      avatar: { style: "kingsbot", seed, color: "#0ea5e9" },
    })),
    summaries: new Map(),
    offline: false,
    nowMs: 0,
  }),
}));

it("gives the top three bot shortcuts 72px avatars and fits a narrow sidebar", async () => {
  await using screen = await render(
    <SidebarProvider>
      <div style={{ width: 270 }} data-row>
        <SidebarBotRow />
      </div>
    </SidebarProvider>,
  );
  const row = screen.container.querySelector<HTMLElement>("[data-row]")!;
  const avatars = row.querySelectorAll<HTMLElement>(".bot-avatar");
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
