import { EnvironmentId, RuntimeRequestId, ThreadId } from "@kingscode/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { Select, SelectTrigger } from "../ui/select";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-shortcuts"),
  createdAt: "2026-10-31T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: true,
    },
  ],
};

it.each<{ focus: string; control: ReactNode; toggles: boolean }>([
  { focus: "a page button", control: <button type="button" aria-label="Focused" />, toggles: true },
  {
    focus: "a dialog",
    control: (
      <div role="dialog">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a popup",
    control: (
      <div data-slot="menu-popup">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a menu",
    control: (
      <div role="menu">
        <button type="button" role="menuitem" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a select",
    control: (
      <select aria-label="Focused">
        <option>One</option>
      </select>
    ),
    toggles: false,
  },
  {
    focus: "a closed select menu",
    control: (
      <Select>
        <SelectTrigger aria-label="Focused" />
      </Select>
    ),
    toggles: false,
  },
  {
    focus: "a device screen that takes the key",
    control: (
      <div
        role="application"
        aria-label="Focused"
        tabIndex={0}
        onKeyDown={(event) => event.preventDefault()}
      />
    ),
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus toggles an option: $toggles",
  async ({ control, toggles }) => {
    const onToggleOption = vi.fn();
    await using screen = await render(
      <>
        {control}
        <ComposerPendingUserInputPanel
          pendingUserInputs={[prompt]}
          cwd={undefined}
          threadRef={threadRef}
          respondingRequestIds={[]}
          answers={{}}
          questionIndex={0}
          onToggleOption={onToggleOption}
          onChangeCustomAnswer={vi.fn()}
          onAdvance={vi.fn()}
          onDismiss={vi.fn()}
        />
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    screen.getByLabelText("Focused").element().focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
  },
);

it("a question with its own answer field saves with a click or Enter and keeps its option", async () => {
  const field = { label: "New address", suffix: ".kingscode.site" };
  const address: PendingUserInput = {
    ...prompt,
    questions: [
      {
        id: "address",
        header: "Your site is live",
        question: "That address is taken.",
        options: [
          { label: "Keep the current address", description: "Keep", value: "keep_current" },
        ],
        multiSelect: false,
        required: false,
        initialAnswer: "taken",
        customAnswerField: field,
      },
    ],
  };
  const onAdvance = vi.fn();
  const onChangeCustomAnswer = vi.fn();
  const onToggleOption = vi.fn();
  const panel = (customAnswer: string) => (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[address]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{ address: { customAnswer } }}
      questionIndex={0}
      onToggleOption={onToggleOption}
      onChangeCustomAnswer={onChangeCustomAnswer}
      onAdvance={onAdvance}
      onDismiss={vi.fn()}
    />
  );
  await using screen = await render(panel("taken"));
  const input = screen.getByRole("textbox", { name: "New address" });
  await expect.element(input).toHaveFocus();
  await expect.element(input).toHaveAccessibleDescription(".kingscode.site That address is taken.");

  await userEvent.keyboard("1");
  expect(onChangeCustomAnswer).toHaveBeenCalledWith("address", "taken1");
  expect(onToggleOption).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(onAdvance).toHaveBeenCalledTimes(1);
  await screen.getByRole("button", { name: "Save" }).click();
  expect(onAdvance).toHaveBeenCalledTimes(2);

  await screen.rerender(panel(" "));
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  await screen.getByRole("button", { name: /Keep the current address/ }).click();
  expect(onToggleOption).toHaveBeenCalledWith("address", "keep_current");
});
