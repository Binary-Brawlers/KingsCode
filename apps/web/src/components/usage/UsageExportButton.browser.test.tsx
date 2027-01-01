import type { MergedUsage } from "@kingscode/shared/usageMerge";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { UsageExportButton } from "./UsageExportButton";

const mocks = vi.hoisted(() => ({ save: vi.fn(), toast: vi.fn() }));
vi.mock("../../lib/saveTextFile", () => ({ saveTextFile: mocks.save }));
vi.mock("../ui/toast", () => ({
  stackedThreadToast: (options: unknown) => options,
  toastManager: { add: mocks.toast },
}));

const rows: MergedUsage["modelPeriods"] = [
  {
    start: "2026-01-02",
    provider: "claude",
    model: "claude-opus",
    costUsd: 0.25,
    totalTokens: 14,
    tokens: {
      uncachedInputTokens: 10,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 4,
      reasoningTokens: 0,
    },
    records: 1,
    unpricedRecords: 0,
    unpricedTokens: 0,
  },
];
const show = (props: { rows: MergedUsage["modelPeriods"]; loading: boolean }) =>
  render(
    <UsageExportButton
      {...props}
      shownWindow={{
        sinceDay: "2026-01-01",
        untilDay: "2026-01-02",
        timeZone: "UTC",
        resolution: "day",
      }}
    />,
  );
const button = page.getByRole("button", { name: "Export CSV", exact: true });

beforeEach(() => {
  mocks.save.mockReset().mockResolvedValue(true);
  mocks.toast.mockReset();
});

it.each([
  { name: "still loading", rows, loading: true },
  { name: "empty", rows: [], loading: false },
])("cannot export usage that is $name", async (props) => {
  await using _screen = await show(props);
  await expect.element(button).toBeDisabled();
});

it("saves the shown rows, and says so when that fails", async () => {
  await using _screen = await show({ rows, loading: false });
  await userEvent.click(button);
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith(
    "kingscode-usage-2026-01-01-to-2026-01-02.csv",
    expect.stringContaining("2026-01-02,Claude Code,claude-opus,10,0,0,4,14,0,0.25\r\n"),
    "text/csv;charset=utf-8",
  );
  expect(mocks.toast).not.toHaveBeenCalled();

  mocks.save.mockRejectedValue(new Error("Disk full"));
  await userEvent.click(button);
  await vi.waitFor(() =>
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", title: "Could not export usage" }),
    ),
  );
});
