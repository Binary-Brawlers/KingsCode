/** What the edit screen does with a whole knight: save when it works, copy it, share it. */
import type { Bot } from "@kingscode/protocol";

import { knightLook } from "../../knights/knightLook.logic";
import { resolveBotAvatar } from "../botAvatar.logic";
import { exportBotAsSkillMarkdown, sanitizeExportFileName } from "../botSetup.logic";
import {
  eventTriggerDraftToUpsertInput,
  eventTriggerToUpsertInput,
  scheduleToUpsertInput,
} from "../botTriggers.logic";
import {
  createBot,
  listBotSkills,
  readBotHome,
  updateBot,
  upsertBotEventTrigger,
  upsertBotSchedule,
  writeBotSkill,
} from "../useBots";
import {
  type KnightWhen,
  promptAfter,
  pullRequestTrigger,
  schedulePayload,
  standingPrompt,
  type StoredWhen,
} from "./knightWhen.logic";

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Switches to `when`, and tells what starts the knight about a new job. What no longer applies is
 * switched off, so its own wording is not lost.
 */
export async function saveWhen(
  botId: string,
  stored: StoredWhen,
  when: KnightWhen,
  job: { readonly before: string; readonly after: string },
): Promise<void> {
  const { schedule, trigger } = stored;
  const payload = schedulePayload(when);
  if (schedule !== null) {
    const now = scheduleToUpsertInput(botId, schedule, payload !== null);
    const next = {
      ...now,
      ...payload,
      prompt: promptAfter(now.prompt, job.before, job.after),
    };
    // Saving a one-time schedule that has passed would be refused, so leave it when nothing changed.
    if (!same(next, scheduleToUpsertInput(botId, schedule, schedule.task.enabled))) {
      await upsertBotSchedule(next);
    }
  } else if (payload !== null) {
    await upsertBotSchedule({
      botId,
      ...payload,
      prompt: standingPrompt(job.after),
      enabled: true,
      runsIn: "new_chat",
      resultsTo: "notification",
    });
  }
  const onPullRequest = when.kind === "pull_request";
  if (trigger !== null) {
    const now = eventTriggerToUpsertInput(botId, trigger, onPullRequest);
    const next = { ...now, prompt: promptAfter(now.prompt, job.before, job.after) };
    if (!same(next, eventTriggerToUpsertInput(botId, trigger, trigger.automation.enabled))) {
      await upsertBotEventTrigger(next);
    }
  } else if (onPullRequest) {
    await upsertBotEventTrigger(
      eventTriggerDraftToUpsertInput(botId, pullRequestTrigger(standingPrompt(job.after))),
    );
  }
}

/** A second knight like this one. Its notes, chats and schedule stay with the first. */
export async function duplicateBot(bot: Bot, name: string): Promise<Bot> {
  const [home, skills] = await Promise.all([readBotHome(bot.id, "soul"), listBotSkills(bot.id)]);
  const copy = await createBot({
    name,
    purpose: bot.purpose,
    soul: home.content,
    avatar: { ...resolveBotAvatar(bot.avatar, bot.id), knight: knightLook(bot) },
    projectIds: [...bot.projectIds],
    modelSelection: bot.modelSelection,
    fallback: bot.fallback,
    runtimeMode: bot.runtimeMode,
  });
  await updateBot({
    id: copy.id,
    tools: bot.tools,
    notifications: bot.notifications,
    limits: bot.limits,
  });
  await Promise.all(skills.map((skill) => writeBotSkill(copy.id, skill.name, skill.content)));
  return copy;
}

/** Saves the knight's instructions and skills as one `SKILL.md`. */
export async function downloadBotAsSkill(bot: Bot): Promise<void> {
  const [home, skills] = await Promise.all([readBotHome(bot.id, "soul"), listBotSkills(bot.id)]);
  const markdown = exportBotAsSkillMarkdown({ bot, soul: home.content, skills });
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = sanitizeExportFileName(bot.slug || bot.name);
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
