/** What can be done from the castle. Each is checked against the work as it is now before it is sent. */
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useBotDirectory } from "../bots/BotDirectory";
import { validateItemAnswer } from "../bots/botItems.logic";
import { answerBotItem, retryBotAssignmentStep } from "../bots/useBots";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { CastleActions } from "./CastleSheet";

export function useCastleActions(): CastleActions {
  const gt = useGT();
  const navigate = useNavigate();
  const { summaries, botAssignments } = useBotDirectory();
  const open = useStableCallback((botId: string) => {
    void navigate({ to: "/bots", search: { bot: botId } });
  });
  const openChat = useStableCallback((botId: string, threadId: string | null) => {
    if (threadId === null) return open(botId);
    void navigate({ to: "/bots", search: { bot: botId, tab: "chat", chat: threadId } });
  });
  const answer = useStableCallback(async (itemId: string, text: string) => {
    const item = [...summaries.values()]
      .flatMap(({ items }) => items)
      .find(({ id }) => id === itemId);
    if (!item?.question || item.status !== "needs_you")
      throw new Error(gt("This question is already answered."));
    if (item.question.onlyOptions === true && !item.question.options.includes(text))
      throw new Error(gt("Choose one of the answers."));
    const problem = validateItemAnswer(text);
    if (problem !== null) throw new Error(problem);
    await answerBotItem(itemId, text);
  });
  const retry = useStableCallback(async (assignmentId: string, stepId: string) => {
    const step = botAssignments
      .find(({ id }) => id === assignmentId)
      ?.steps.find(({ id }) => id === stepId);
    if (step?.status !== "failed") throw new Error(gt("This work is not stopped any more."));
    await retryBotAssignmentStep({ id: assignmentId, stepId });
  });
  return { open, openChat, answer, retry };
}
