import type {
  BotSkillImportToBotInput,
  BotSkillImportPreview,
  BotTemplate,
} from "@kingscode/protocol";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import type { ImageReferenceTag } from "../botKnowledge.logic";
import { eventTriggerDescription, scheduleDescription } from "../botTriggers.logic";

/** A `SKILL.md` that was read, and where to read it again once the bot exists. */
export interface SkillImport {
  readonly preview: BotSkillImportPreview;
  readonly source: Omit<BotSkillImportToBotInput, "id">;
}

export type StagedKnowledgeItem =
  | {
      readonly key: string;
      readonly kind: "file" | "image";
      readonly file: File;
      readonly tag?: ImageReferenceTag;
    }
  | {
      readonly key: string;
      readonly kind: "link";
      readonly url: string;
      readonly title: string;
      readonly snapshot: boolean;
    }
  | {
      readonly key: string;
      readonly kind: "folder";
      readonly path: string;
      readonly title: string;
    };

/** What a staged attachment is called in the list and in errors. */
export function stagedItemName(item: StagedKnowledgeItem): string {
  if (item.kind === "link") return item.title || item.url;
  if (item.kind === "folder") return item.title || item.path;
  return item.file.name;
}

/** Everything that wakes a template's bot, in plain words. */
export function templateTriggers(
  template: BotTemplate,
  resolve: MessageResolver,
): ReadonlyArray<{ readonly name: string; readonly when: string }> {
  return [
    ...template.schedules.map(({ title, schedule }) => ({
      name: title,
      when:
        schedule.type === "webhook"
          ? resolve(msg("When another app sends an update"))
          : scheduleDescription(schedule, resolve),
    })),
    ...template.eventTriggers.map(({ name, trigger }) => ({
      name,
      when: eventTriggerDescription(trigger, resolve),
    })),
  ];
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
