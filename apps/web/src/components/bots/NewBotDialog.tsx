/**
 * A new knight on one screen: say the job in a sentence, start from a template or bring a
 * `SKILL.md`, and the knight stands there dressed for it. Four lines say how it is set up, and
 * each opens to change it. The edit screen (`KnightEditor`) has the same lines.
 */
import type { Bot, BotAvatar as BotAvatarValue, BotTemplate } from "@kingscode/protocol";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { KnightScene } from "../knights/KnightScene";
import { draftKnightLook } from "../knights/knightLook.logic";
import { knightLookLine } from "../knights/knightLook.labels";
import { KnightWardrobe } from "../knights/KnightWardrobe";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { useBotModelChoices } from "./BotModelPicker";
import { taskModelSelection } from "./botModel.logic";
import { BOT_AVATAR_COLORS, hashString, resolveBotAvatar } from "./botAvatar.logic";
import {
  classifyUploadKind,
  fileToBase64,
  isLikelyUrl,
  validateKnowledgeFileSize,
} from "./botKnowledge.logic";
import { draftBotFromPrompt } from "./botQuickDraft.logic";
import { eventTriggerDraftToUpsertInput } from "./botTriggers.logic";
import { KnightRow, type KnightRowId, Tick } from "./knightForm/FormParts";
import {
  JobText,
  KnowledgeField,
  LimitChoices,
  useProjects,
  WhenChoices,
} from "./knightForm/KnightFields";
import {
  choosesNoProject,
  limitedFallback,
  limitedProjects,
  limitedTools,
  limitsLine,
  newKnightLimits,
} from "./knightForm/knightLimits.logic";
import { soulBody, writeSoul } from "./knightForm/knightSoul.logic";
import {
  jobWithoutTiming,
  ONLY_WHEN_ASKED,
  pullRequestTrigger,
  schedulePayload,
  standingPrompt,
  whenFromDraft,
  whenLine,
} from "./knightForm/knightWhen.logic";
import { NewKnightAsk } from "./newBot/NewKnightAsk";
import {
  errorText,
  type SkillImport,
  type StagedKnowledgeItem,
  stagedItemName,
  templateTriggers,
} from "./newBot/newBotTypes";
import {
  addBotKnowledgeFile,
  addBotKnowledgeFolder,
  addBotKnowledgeLink,
  createBot,
  importSkillToBot,
  updateBot,
  upsertBotEventTrigger,
  upsertBotSchedule,
} from "./useBots";

const newKey = () => `${Date.now()}-${Math.random()}`;

/** A new knight's colors and shapes come from its seed, so it keeps them while the job is typed. */
function newAvatar(): BotAvatarValue {
  const seed = Math.floor(Math.random() * 10_000);
  return {
    style: "kingsbot",
    color: BOT_AVATAR_COLORS[hashString(String(seed)) % BOT_AVATAR_COLORS.length] ?? "#6366f1",
    seed,
  };
}

export interface ChatKnightDraft {
  text: string;
  name: string;
  instructions: string;
  knowledge: StagedKnowledgeItem[];
  skill: SkillImport | null;
  projectId: string | null;
  model: import("@kingscode/contracts").ModelSelection | null;
  onCreated: (bot: Bot) => void;
}
export function NewBotDialog({
  chat,
  open,
  initialTemplateId,
  initialMode,
  onOpenChange,
}: {
  readonly chat?: ChatKnightDraft;
  readonly open: boolean;
  /** Opens with this template's knight ready. */
  readonly initialTemplateId?: string;
  /** Opens with the skills in view when set to `"skill"`. */
  readonly initialMode?: "pick" | "skill";
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
    >
      <DialogPopup className="h-[min(50rem,92dvh)] overflow-hidden bg-background p-0 max-sm:h-full sm:max-w-[min(78rem,calc(100vw-3rem))]">
        <NewKnight
          chat={chat}
          initialTemplateId={initialTemplateId}
          startWithSkills={initialMode === "skill"}
          saving={saving}
          onSavingChange={setSaving}
          onClose={() => onOpenChange(false)}
        />
      </DialogPopup>
    </Dialog>
  );
}

/** What was already made when some of the setup failed, so trying again adds only the rest. */
interface MadeSoFar {
  readonly bot: Bot;
  readonly started: boolean;
  readonly toolsSaved: boolean;
}

function NewKnight({
  chat,
  initialTemplateId,
  startWithSkills,
  saving,
  onSavingChange,
  onClose,
}: {
  readonly chat: ChatKnightDraft | undefined;
  readonly initialTemplateId: string | undefined;
  readonly startWithSkills: boolean;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const defaultRuntimeMode = usePrimarySettings((settings) => settings.defaultRuntimeMode);
  const { settings, entries } = useBotModelChoices();

  const [draftedChat] = useState(() => (chat ? draftBotFromPrompt(chat.text) : null));
  const [ready, setReady] = useState(!!chat);
  /** Going back from the template this opened at must not open it again. */
  const [startTemplateId, setStartTemplateId] = useState(initialTemplateId);
  const [sentence, setSentence] = useState(chat?.text ?? "");
  const [open, setOpen] = useState<KnightRowId | null>(null);

  const [name, setName] = useState(
    chat?.name || chat?.skill?.preview.suggestedName || draftedChat?.name || "",
  );
  const [purpose, setPurpose] = useState(
    chat?.skill?.preview.suggestedPurpose ?? draftedChat?.purpose ?? chat?.text ?? "",
  );
  const [instructions, setInstructions] = useState(
    chat?.instructions || soulBody(chat?.skill?.preview.soulDraft ?? draftedChat?.soul ?? ""),
  );
  const [avatar, setAvatar] = useState<BotAvatarValue>(newAvatar);
  const [when, setWhen] = useState(ONLY_WHEN_ASKED);
  const [tell, setTell] = useState(true);
  const [limits, setLimits] = useState(() =>
    chat
      ? {
          ...newKnightLimits("approval-required"),
          model: chat.model,
          network: false,
          githubRead: false,
          ...(chat.projectId ? { scope: "some" as const, projectIds: [chat.projectId] } : {}),
        }
      : newKnightLimits(defaultRuntimeMode),
  );
  const [knowledge, setKnowledge] = useState<ReadonlyArray<StagedKnowledgeItem>>(
    chat?.knowledge ?? [],
  );
  const [template, setTemplate] = useState<BotTemplate | null>(null);
  const [triggersOn, setTriggersOn] = useState<ReadonlySet<string>>(() => new Set());
  const [skill, setSkill] = useState<SkillImport | null>(chat?.skill ?? null);

  const [made, setMade] = useState<MadeSoFar | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { projects, error: projectsError } = useProjects(ready);
  const defaultModel = scheduledTaskDefaultModel(settings, null, entries);

  // The knight takes up the right tool while the job is still being typed.
  const typed = ready ? null : draftBotFromPrompt(sentence);
  const look = draftKnightLook(
    typed === null ? avatar : { ...avatar, color: typed.avatar.color },
    ready ? purpose : sentence,
  );

  const show = () => {
    setOpen(null);
    setError(null);
    setReady(true);
  };

  const draft = (text: string) => {
    const drafted = draftBotFromPrompt(text);
    if (drafted === null) return;
    const job = jobWithoutTiming(drafted.purpose);
    setSentence(text);
    setStartTemplateId(undefined);
    setTemplate(null);
    setSkill(null);
    setName(drafted.name);
    setPurpose(job);
    setInstructions(soulBody(drafted.soul));
    setAvatar({ ...avatar, color: drafted.avatar.color });
    setWhen(whenFromDraft(text, drafted.schedule));
    show();
  };

  const startFromTemplate = (picked: BotTemplate) => {
    setTemplate(picked);
    setStartTemplateId(undefined);
    setSkill(null);
    setName(picked.name);
    setPurpose(picked.summary);
    setInstructions("");
    setAvatar(resolveBotAvatar(picked.avatar, picked.name));
    setWhen(ONLY_WHEN_ASKED);
    // Everything a template brings starts on, so the knight works right away.
    setTriggersOn(new Set(templateTriggers(picked, messages).map((trigger) => trigger.name)));
    show();
  };

  const startFromSkill = (imported: SkillImport) => {
    setSkill(imported);
    setTemplate(null);
    setName(imported.preview.suggestedName);
    setPurpose(imported.preview.suggestedPurpose);
    setInstructions(soulBody(imported.preview.soulDraft));
    setWhen(ONLY_WHEN_ASKED);
    show();
  };

  const stageFiles = (files: ReadonlyArray<File>) => {
    setError(null);
    const taken: StagedKnowledgeItem[] = [];
    for (const file of files) {
      const problem = validateKnowledgeFileSize(file.size);
      if (problem !== null) {
        setError(`${file.name}: ${problem}`);
        continue;
      }
      const kind = classifyUploadKind(file);
      taken.push({
        key: newKey(),
        kind,
        file,
        ...(kind === "image" ? { tag: "reference" as const } : {}),
      });
    }
    setKnowledge((current) => [...current, ...taken]);
  };

  const stageText = (text: string) => {
    const key = newKey();
    setError(null);
    setKnowledge((current) => [
      ...current,
      isLikelyUrl(text)
        ? { key, kind: "link", url: text, title: "", snapshot: true }
        : { key, kind: "folder", path: text, title: "" },
    ]);
    return true;
  };

  const problem =
    name.trim().length === 0
      ? gt("Give this knight a name.")
      : choosesNoProject(limits)
        ? gt("Choose at least one workspace, or let them see all.")
        : null;

  const send = async () => {
    if (problem !== null || saving) return;
    onSavingChange(true);
    setError(null);
    try {
      // Read every file first: one that cannot be read must not leave a knight half set up.
      const contents = new Map<string, string>();
      for (const item of knowledge) {
        if (item.kind === "file" || item.kind === "image") {
          contents.set(item.key, await fileToBase64(item.file));
        }
      }
      const job = purpose.trim();
      const model = limits.model ?? defaultModel;
      const projectIds = limitedProjects(limits);
      const bot =
        made?.bot ??
        (await createBot({
          name: name.trim(),
          avatar: { ...avatar, knight: look },
          runtimeMode: limits.runtimeMode,
          ...(job.length === 0 ? {} : { purpose: job }),
          ...(instructions.trim().length === 0 ? {} : { soul: writeSoul(name, job, instructions) }),
          ...(projectIds.length === 0 ? {} : { projectIds }),
          ...(model === null ? {} : { modelSelection: taskModelSelection(model) }),
          ...(limits.backups.length === 0 && limits.waitForReset
            ? {}
            : { fallback: limitedFallback(limits) }),
          ...(template === null
            ? {}
            : { templateId: template.id, enabledTemplateTriggers: [...triggersOn] }),
        }));

      const problems: string[] = [];
      const attempt = async (what: string, work: () => Promise<unknown>) => {
        try {
          await work();
          return true;
        } catch (cause) {
          problems.push(`${what}: ${errorText(cause)}`);
          return false;
        }
      };

      if (skill !== null) {
        const added = await attempt(skill.preview.skillFileName, async () => {
          const { warnings } = await importSkillToBot({ id: bot.id, ...skill.source });
          if (warnings.length > 0) {
            toastManager.add({
              type: "warning",
              title: gt("Some of the skill was left out"),
              description: warnings.join(" · "),
            });
          }
        });
        if (added) setSkill(null);
      }

      const notAdded: StagedKnowledgeItem[] = [];
      for (const item of knowledge) {
        const added = await attempt(stagedItemName(item), () =>
          item.kind === "link"
            ? addBotKnowledgeLink({ id: bot.id, url: item.url, snapshot: item.snapshot })
            : item.kind === "folder"
              ? addBotKnowledgeFolder({ id: bot.id, path: item.path })
              : addBotKnowledgeFile({
                  id: bot.id,
                  fileName: item.file.name,
                  contentBase64: contents.get(item.key) ?? "",
                  kind: item.kind,
                  title: item.file.name,
                  ...(item.file.type ? { mimeType: item.file.type } : {}),
                  ...(item.kind === "image" && item.tag ? { tag: item.tag } : {}),
                }),
        );
        if (!added) notAdded.push(item);
      }

      let started = made?.started ?? false;
      if (template === null && !started) {
        const schedule = schedulePayload(when);
        if (when.kind === "pull_request") {
          started = await attempt(gt("When"), () =>
            upsertBotEventTrigger(
              eventTriggerDraftToUpsertInput(bot.id, pullRequestTrigger(standingPrompt(job))),
            ),
          );
        } else if (schedule !== null) {
          started = await attempt(gt("When"), () =>
            upsertBotSchedule({
              botId: bot.id,
              title: schedule.title,
              prompt: standingPrompt(job),
              enabled: true,
              schedule: schedule.schedule,
              runsIn: "new_chat",
              resultsTo: "notification",
            }),
          );
        }
      }

      const tools = limitedTools(bot.tools, limits);
      let toolsSaved = made?.toolsSaved ?? false;
      if (!toolsSaved) {
        toolsSaved = await attempt(gt("Limits"), () =>
          updateBot({
            id: bot.id,
            notifications: { ...bot.notifications, taskComplete: tell },
            tools,
          }),
        );
      }

      onSavingChange(false);
      if (problems.length > 0) {
        setMade({ bot, started, toolsSaved });
        setKnowledge(notAdded);
        setError(problems.join(" · "));
        return;
      }
      chat?.onCreated(bot);
      onClose();
      if (!chat) void navigate({ to: "/bots", search: { bot: bot.id, tab: "overview" } });
    } catch (cause) {
      onSavingChange(false);
      setError(errorText(cause));
    }
  };

  const toggle = (row: KnightRowId) => setOpen(open === row ? null : row);
  const triggers = template === null ? [] : templateTriggers(template, messages);
  const activeTriggers = triggers.filter((trigger) => triggersOn.has(trigger.name));
  // Once the knight exists, trying again only adds what failed: these would no longer be saved.
  const settled = made !== null || saving;

  return (
    <div className="flex size-full min-h-0 flex-col md:flex-row">
      <KnightScene look={look} className="h-[30dvh] shrink-0 md:h-auto md:w-[43%]" />
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="flex min-h-full flex-col p-6 sm:p-10">
          {ready ? (
            <>
              <DialogTitle className="sr-only">
                {made === null
                  ? gt("New knight")
                  : gt("{name} is almost ready", { name: made.bot.name })}
              </DialogTitle>
              <input
                aria-label={gt("Name")}
                value={name}
                disabled={settled}
                className="-ml-2 w-full rounded-lg bg-transparent px-2 text-3xl leading-tight font-medium tracking-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-100 sm:pr-10"
                onChange={(event) => setName(event.target.value)}
              />
              <DialogDescription className="mt-1 text-base">
                {made === null
                  ? gt("Dressed and ready. Change anything you like.")
                  : gt("At the table, but some of the setup could not be added.")}
              </DialogDescription>
              {chat && (
                <div className="mt-3 space-y-1 rounded-lg border bg-muted/30 p-3 text-sm">
                  <p className="font-medium">{gt("Review before creating")}</p>
                  <p>
                    {limits.model
                      ? [limits.model.instanceId, limits.model.model].filter(Boolean).join(" · ")
                      : gt("Default model")}
                  </p>
                  {skill && (
                    <p>
                      {gt("Skill")} · {skill.preview.skillFileName}
                    </p>
                  )}
                  {knowledge.map((item) => (
                    <p key={item.key} className="break-all">
                      {item.kind === "folder" ? gt("Folder") : gt("Knowledge")} ·{" "}
                      {stagedItemName(item)}
                    </p>
                  ))}
                  {chat.instructions && (
                    <details>
                      <summary className="cursor-pointer">
                        {gt("Instructions from Markdown")}
                      </summary>
                      <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap text-xs">
                        {instructions}
                      </pre>
                    </details>
                  )}
                </div>
              )}
              <div className="-mx-4 mt-5 grid gap-1.5">
                <KnightRow
                  title={gt("Look")}
                  line={knightLookLine(look, messages)}
                  open={open === "look"}
                  onToggle={() => toggle("look")}
                >
                  <KnightWardrobe
                    figure={false}
                    value={look}
                    disabled={settled}
                    onChange={(knight) => setAvatar({ ...avatar, knight })}
                  />
                </KnightRow>
                <KnightRow
                  title={gt("Job")}
                  line={purpose.trim() || gt("Nothing yet")}
                  open={open === "job"}
                  onToggle={() => toggle("job")}
                >
                  <JobText
                    purpose={purpose}
                    instructions={instructions}
                    instructionsHint={
                      template === null
                        ? undefined
                        : gt("The template brings its own. What you write here replaces them.")
                    }
                    disabled={settled}
                    onPurposeChange={setPurpose}
                    onInstructionsChange={setInstructions}
                  />
                  <KnowledgeField
                    things={[
                      ...(skill === null
                        ? []
                        : [{ key: "skill", name: skill.preview.skillFileName }]),
                      ...knowledge.map((item) => ({ key: item.key, name: stagedItemName(item) })),
                    ]}
                    busy={saving}
                    onAddText={stageText}
                    onAddFiles={stageFiles}
                    onRemove={(key) => {
                      if (key === "skill") setSkill(null);
                      else setKnowledge((current) => current.filter((item) => item.key !== key));
                    }}
                  />
                </KnightRow>
                <KnightRow
                  title={gt("When")}
                  line={
                    triggers.length === 0
                      ? whenLine(when, messages)
                      : activeTriggers.length === 0
                        ? whenLine(ONLY_WHEN_ASKED, messages)
                        : activeTriggers.map((trigger) => trigger.when).join(", ")
                  }
                  open={open === "when"}
                  onToggle={() => toggle("when")}
                >
                  {triggers.length === 0 ? (
                    <WhenChoices
                      when={when}
                      tell={tell}
                      disabled={settled}
                      onChange={setWhen}
                      onTellChange={setTell}
                    />
                  ) : (
                    <div>
                      {triggers.map((trigger) => (
                        <Tick
                          key={trigger.name}
                          label={`${trigger.name} (${trigger.when})`}
                          checked={triggersOn.has(trigger.name)}
                          disabled={settled}
                          onChange={(on) => {
                            const next = new Set(triggersOn);
                            if (on) next.add(trigger.name);
                            else next.delete(trigger.name);
                            setTriggersOn(next);
                          }}
                        />
                      ))}
                      <Tick
                        label={gt("Tell me when they finish")}
                        checked={tell}
                        disabled={settled}
                        onChange={setTell}
                      />
                    </div>
                  )}
                </KnightRow>
                <KnightRow
                  title={gt("Limits")}
                  line={limitsLine(limits, projects, messages)}
                  open={open === "limits"}
                  onToggle={() => toggle("limits")}
                >
                  <LimitChoices
                    limits={limits}
                    defaultModel={defaultModel}
                    projects={projects}
                    projectsError={projectsError}
                    disabled={settled}
                    onChange={setLimits}
                  />
                </KnightRow>
              </div>
              {(problem ?? error) === null ? null : (
                <p role="alert" className="mt-4 text-sm text-destructive">
                  {problem ?? error}
                </p>
              )}
              <div className="mt-6 flex flex-wrap gap-2">
                <Button size="xl" disabled={saving || problem !== null} onClick={() => void send()}>
                  {saving
                    ? gt("Sending…")
                    : made === null
                      ? gt("Send to the table")
                      : gt("Try again")}
                </Button>
                {made === null ? (
                  <Button
                    size="xl"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => (chat ? onClose() : setReady(false))}
                  >
                    {gt("Back")}
                  </Button>
                ) : (
                  <Button
                    size="xl"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => {
                      onClose();
                      void navigate({
                        to: "/bots",
                        search: { bot: made.bot.id, tab: "overview" },
                      });
                    }}
                  >
                    {gt("Open {name}", { name: made.bot.name })}
                  </Button>
                )}
              </div>
            </>
          ) : (
            <NewKnightAsk
              sentence={sentence}
              initialTemplateId={startTemplateId}
              startWithSkills={startWithSkills}
              onSentenceChange={setSentence}
              onDraft={draft}
              onTemplate={startFromTemplate}
              onSkill={startFromSkill}
            />
          )}
        </div>
      </div>
    </div>
  );
}
