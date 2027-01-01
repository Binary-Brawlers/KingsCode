/** An agent's Setup: the same screen that made its knight, now with the knight at work in it. */
import type { Bot, BotKnowledgeEntry, BotUpdateInput } from "@kingscode/protocol";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { cn } from "../../lib/utils";
import { KnightScene } from "../knights/KnightScene";
import { knightLookLine } from "../knights/knightLook.labels";
import { type KnightLook, knightLook, sameKnightLook } from "../knights/knightLook.logic";
import { KnightWardrobe } from "../knights/KnightWardrobe";
import { useKnightLive, useTemperament } from "../knights/useKnightLive";
import { Button } from "../ui/button";
import { BotCapabilityMatrix } from "./BotCapabilityMatrix";
import {
  type BotSetupSectionId,
  BotHomeFooter,
  createSetupDraftRegistry,
  EMPTY_DRAFT_SNAPSHOT,
  LimitsSection,
  MemorySection,
  NotificationsSection,
  SetupDraftContext,
  useBotHomeFile,
} from "./BotSetupSections";
import { BotSkillsSection } from "./BotSkillsSection";
import { BotTriggersTab } from "./BotTriggersTab";
import { type BotAvatarReaction, resolveBotAvatar } from "./botAvatar.logic";
import {
  classifyUploadKind,
  fileToBase64,
  isLikelyUrl,
  validateKnowledgeFileSize,
} from "./botKnowledge.logic";
import { activeBotRun, botStatusLine, type BotSummary } from "./botStatus.logic";
import { eventTriggerDescription, scheduleDescription } from "./botTriggers.logic";
import { useBotDirectory } from "./BotDirectory";
import { KnightRow, type KnightRowId, More } from "./knightForm/FormParts";
import { downloadBotAsSkill, duplicateBot, saveWhen } from "./knightForm/knightActions";
import {
  JobText,
  KnowledgeField,
  LimitChoices,
  useProjects,
  WhenChoices,
} from "./knightForm/KnightFields";
import {
  changedLimits,
  choosesNoProject,
  type KnightLimits,
  knightLimits,
  limitsLine,
  sameLimits,
} from "./knightForm/knightLimits.logic";
import { editSoul, soulBody } from "./knightForm/knightSoul.logic";
import {
  type KnightWhen,
  sameWhen,
  whenFromTriggers,
  whenLine,
} from "./knightForm/knightWhen.logic";
import { errorText } from "./newBot/newBotTypes";
import {
  addBotKnowledgeFile,
  addBotKnowledgeFolder,
  addBotKnowledgeLink,
  deleteBot,
  deleteBotKnowledge,
  listBotKnowledge,
  runBotNow,
  setBotPaused,
  updateBot,
} from "./useBots";

const ROW_OF: Readonly<Record<BotSetupSectionId, KnightRowId>> = {
  profile: "look",
  instructions: "job",
  knowledge: "job",
  skills: "job",
  memory: "job",
  schedule: "when",
  notifications: "when",
  permissions: "limits",
  brain: "limits",
  limits: "limits",
};

/** Only what was changed here. Everything else keeps following the saved bot. */
interface Edits {
  readonly name?: string;
  readonly purpose?: string;
  readonly look?: KnightLook;
  readonly instructions?: string;
  readonly when?: KnightWhen;
  readonly tell?: boolean;
  readonly limits?: KnightLimits;
}

export function KnightEditor({
  initialModel,
  bot,
  bots,
  summary,
  section,
  reaction,
  onReaction,
}: {
  readonly initialModel?: KnightLimits["model"];
  readonly bot: Bot;
  /** The `useBots` snapshot; its identity changes whenever the daemon pushes on the `bots` topic. */
  readonly bots: ReadonlyArray<Bot>;
  readonly summary: BotSummary;
  /** Opens the row this belongs to. */
  readonly section: string | undefined;
  readonly reaction: BotAvatarReaction;
  readonly onReaction: (reaction: BotAvatarReaction) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { nowMs } = useBotDirectory();
  const { state } = useKnightLive(bot);
  const [temperament, setTemperament] = useTemperament(bot.id);

  const rowOfSection =
    section === undefined ? null : (ROW_OF[section as BotSetupSectionId] ?? null);
  const [open, setOpen] = useState<KnightRowId | null>(rowOfSection);
  const [shownSection, setShownSection] = useState(section);
  if (section !== shownSection) {
    setShownSection(section);
    if (rowOfSection !== null) setOpen(rowOfSection);
  }
  useEffect(() => {
    if (section === "profile") {
      document.getElementById("bot-setup-profile")?.scrollIntoView({ block: "nearest" });
    }
  }, [bot.id, section]);
  const toggle = (row: KnightRowId) => setOpen(open === row ? null : row);

  const [edits, setEdits] = useState<Edits>(() =>
    initialModel ? { limits: { ...knightLimits(bot), model: initialModel } } : {},
  );
  const edit = (part: Edits) => setEdits((current) => ({ ...current, ...part }));
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The editors under "More" keep their own drafts; one button saves them along with the rest.
  const [registry] = useState(createSetupDraftRegistry);
  const inside = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    () => EMPTY_DRAFT_SNAPSHOT,
  );

  const soul = useBotHomeFile(bot.id, "soul");
  const saved = useMemo(() => ({ look: knightLook(bot), limits: knightLimits(bot) }), [bot]);
  const stored = useMemo(
    () => whenFromTriggers(summary.schedules, summary.triggers),
    [summary.schedules, summary.triggers],
  );

  // Saving a schedule takes a moment to come back: until then the choice stays as it was picked.
  if (edits.when !== undefined && stored !== null && sameWhen(edits.when, stored.when)) {
    const { when: _saved, ...rest } = edits;
    setEdits(rest);
  }

  const name = edits.name ?? bot.name;
  const purpose = edits.purpose ?? bot.purpose;
  const look = edits.look ?? saved.look;
  const instructions =
    edits.instructions ?? (soul.savedContent === null ? null : soulBody(soul.savedContent));
  const when = edits.when ?? stored?.when ?? null;
  const tell = edits.tell ?? bot.notifications.taskComplete;
  const limits = edits.limits ?? saved.limits;

  const changed = {
    name: name.trim() !== bot.name,
    purpose: purpose.trim() !== bot.purpose,
    look: !sameKnightLook(look, saved.look),
    instructions:
      edits.instructions !== undefined &&
      soul.savedContent !== null &&
      edits.instructions !== soulBody(soul.savedContent),
    when: edits.when !== undefined && stored !== null && !sameWhen(edits.when, stored.when),
    tell: tell !== bot.notifications.taskComplete,
    limits: !sameLimits(limits, saved.limits),
  };
  const dirty = Object.values(changed).some(Boolean) || inside.dirtyIds.length > 0;
  const { projects, error: projectsError } = useProjects(limits.scope === "some");
  const working = activeBotRun(summary) !== null;
  const saving = busy || soul.saving || inside.anySaving;

  const problem =
    name.trim().length === 0
      ? gt("Give this knight a name.")
      : choosesNoProject(limits)
        ? gt("Choose at least one workspace, or let them see all.")
        : null;

  /** Runs `work` with the buttons off, showing its error. Resolves to whether it worked. */
  const act = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    let worked = true;
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause));
      worked = false;
    }
    setBusy(false);
    return worked;
  };

  /** Lets go of the edits that are saved, unless they were changed again in the meantime. */
  const settle = (...parts: ReadonlyArray<keyof Edits>) =>
    setEdits((current) =>
      Object.fromEntries(
        Object.entries(current).filter(
          ([part, value]) =>
            !parts.includes(part as keyof Edits) || value !== edits[part as keyof Edits],
        ),
      ),
    );

  const save = async (): Promise<boolean> => {
    if (problem !== null) return false;
    const patch: BotUpdateInput = {
      id: bot.id,
      ...(changed.name ? { name: name.trim() } : {}),
      ...(changed.purpose ? { purpose: purpose.trim() } : {}),
      ...(changed.look
        ? { avatar: { ...resolveBotAvatar(bot.avatar, bot.id), knight: look } }
        : {}),
      ...(changed.tell ? { notifications: { ...bot.notifications, taskComplete: tell } } : {}),
      ...changedLimits(bot, saved.limits, limits),
    };
    const worked = await act(async () => {
      if (Object.keys(patch).length > 1) await updateBot(patch);
      settle("name", "purpose", "look", "tell", "limits");
      if (stored !== null && when !== null && (changed.when || changed.purpose)) {
        await saveWhen(bot.id, stored, when, { before: bot.purpose, after: purpose.trim() });
      }
    });
    if (!worked) return false;
    const before = soul.savedContent;
    if (before !== null && instructions !== null) {
      const after = editSoul(before, bot, { name, purpose, body: instructions });
      if (after !== before) {
        const ok = await soul.save((latest) => {
          if (latest === before) return after;
          // Importing a skill adds a summary to the end; keep it after this edit.
          const base = before.trimEnd();
          return latest.startsWith(`${base}\n`)
            ? `${after.trimEnd()}${latest.slice(base.length)}`
            : null;
        });
        if (!ok) return false;
      }
    }
    settle("instructions");
    return registry.saveAll();
  };

  const undo = () => {
    setEdits({});
    setError(null);
    soul.clearError();
    registry.discardAll();
  };

  const runOnce = async () => {
    if (dirty && !(await save())) return;
    await act(() => runBotNow(bot.id));
  };

  const active = [
    ...summary.schedules
      .filter(({ task }) => task.enabled)
      .map(({ task }) => scheduleDescription(task.schedule, messages)),
    ...summary.triggers
      .filter(({ automation }) => automation.enabled)
      .map(({ automation }) => eventTriggerDescription(automation.trigger, messages)),
  ];
  const whenText = when === null ? active.join(", ") : whenLine(when, messages);
  const status = bot.paused
    ? gt("Resting. {name} keeps every chat and note.", { name: bot.name })
    : botStatusLine(bot, summary, nowMs, messages);

  return (
    <SetupDraftContext value={registry}>
      <div className="flex min-h-0 flex-1 flex-col bg-background md:flex-row">
        <KnightScene
          look={look}
          state={state}
          reaction={reaction}
          className="h-[30dvh] shrink-0 md:h-auto md:w-[40%]"
        />
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="flex min-h-full max-w-3xl flex-col p-6 sm:p-10">
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label={gt("Name")}
                value={name}
                className="-ml-2 min-w-40 flex-1 rounded-lg bg-transparent px-2 text-3xl leading-tight font-medium tracking-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(event) => edit({ name: event.target.value })}
              />
              <Button
                size="lg"
                variant="secondary"
                disabled={saving || bot.paused || working || problem !== null}
                onClick={() => void runOnce()}
              >
                {working ? gt("Working…") : gt("Try it once")}
              </Button>
            </div>
            <p className="mt-1 text-base text-muted-foreground">{status}</p>

            <div className="-mx-4 mt-5 grid gap-1.5">
              <KnightRow
                title={gt("Look")}
                line={knightLookLine(look, messages)}
                open={open === "look"}
                onToggle={() => toggle("look")}
              >
                <label
                  id="bot-setup-profile"
                  className="mb-3 flex items-center justify-between gap-3 text-sm"
                >
                  {gt("Movement on this device")}
                  <select
                    className="rounded-md border bg-background p-1"
                    value={temperament}
                    onChange={(e) => setTemperament(Number(e.target.value))}
                  >
                    {[gt("Individual"), gt("Deliberate"), gt("Curious"), gt("Eager")].map(
                      (name, i) => (
                        <option key={i} value={i}>
                          {name}
                        </option>
                      ),
                    )}
                  </select>
                </label>
                <KnightWardrobe
                  figure={false}
                  value={look}
                  onChange={(next) => edit({ look: next })}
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
                  onPurposeChange={(next) => edit({ purpose: next })}
                  onInstructionsChange={(next) => edit({ instructions: next })}
                />
                {soul.error === null ? null : (
                  <p role="alert" className="text-sm text-destructive">
                    {soul.error}
                  </p>
                )}
                <Knowledge bot={bot} bots={bots} />
                <More
                  label={gt("Skills, notes and files")}
                  initiallyOpen={section === "skills" || section === "memory"}
                >
                  <BotSkillsSection bot={bot} bots={bots} />
                  <MemorySection botId={bot.id} />
                  <BotHomeFooter path={bot.homePath} />
                  <Button
                    size="sm"
                    variant="secondary"
                    className="justify-self-start"
                    disabled={saving}
                    onClick={() => void act(() => downloadBotAsSkill(bot))}
                  >
                    {gt("Save as a SKILL.md to share")}
                  </Button>
                </More>
              </KnightRow>

              <KnightRow
                title={gt("When")}
                line={whenText}
                open={open === "when"}
                onToggle={() => toggle("when")}
              >
                {when === null ? null : (
                  <WhenChoices
                    when={when}
                    tell={tell}
                    onChange={(next) => edit({ when: next })}
                    onTellChange={(next) => edit({ tell: next })}
                  />
                )}
                <More
                  key={when === null ? "full" : "simple"}
                  label={gt("Every schedule, event and notification")}
                  initiallyOpen={when === null || section === "notifications"}
                >
                  <BotTriggersTab bot={bot} bots={bots} embedded />
                  <NotificationsSection bot={bot} />
                </More>
              </KnightRow>

              <KnightRow
                title={gt("Limits")}
                line={limitsLine(limits, projects, messages)}
                open={open === "limits"}
                onToggle={() => toggle("limits")}
              >
                <LimitChoices
                  limits={limits}
                  defaultModel={null}
                  projects={projects}
                  projectsError={projectsError}
                  onChange={(next) => edit({ limits: next })}
                />
                <More
                  label={gt("Safety limits and developer tools")}
                  initiallyOpen={section === "limits"}
                >
                  <LimitsSection bot={bot} />
                  <BotCapabilityMatrix bot={bot} advancedOnly />
                </More>
              </KnightRow>
            </div>

            {(problem ?? error) === null ? null : (
              <p role="alert" className="mt-4 text-sm text-destructive">
                {problem ?? error}
              </p>
            )}

            <div
              className={cn(
                "mt-auto flex min-h-11 flex-wrap items-center gap-2 pt-6",
                // What was changed far down a row can still be saved without scrolling for it.
                dirty &&
                  "sticky bottom-0 z-10 -mx-6 -mb-6 bg-background px-6 pt-4 pb-6 sm:-mx-10 sm:-mb-10 sm:px-10",
              )}
            >
              {dirty ? (
                <>
                  <Button
                    size="xl"
                    disabled={saving || problem !== null}
                    onClick={() => void save()}
                  >
                    {saving ? gt("Saving…") : gt("Save changes")}
                  </Button>
                  <Button size="xl" variant="ghost" disabled={saving} onClick={undo}>
                    {gt("Undo")}
                  </Button>
                </>
              ) : deleting ? (
                <>
                  <span className="text-base sm:text-[15px]">
                    {gt("Delete {name}? The chats are archived.", { name: bot.name })}
                  </span>
                  <Button
                    size="xl"
                    variant="ghost-destructive"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await deleteBot(bot.id);
                        void navigate({ to: "/bots", search: {} });
                      })
                    }
                  >
                    {gt("Delete")}
                  </Button>
                  <Button
                    size="xl"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setDeleting(false);
                      onReaction("none");
                    }}
                  >
                    {gt("Keep")}
                  </Button>
                </>
              ) : (
                <div className="-ml-3.5 flex flex-wrap gap-1">
                  <Button
                    size="xl"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void act(() => setBotPaused(bot.id, !bot.paused))}
                  >
                    {bot.paused ? gt("Wake") : gt("Rest")}
                  </Button>
                  <Button
                    size="xl"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        const copy = await duplicateBot(bot, gt("{name} copy", { name: bot.name }));
                        void navigate({ to: "/bots", search: { bot: copy.id, tab: "setup" } });
                      })
                    }
                  >
                    {gt("Duplicate")}
                  </Button>
                  <Button
                    size="xl"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setDeleting(true);
                      onReaction("worried");
                    }}
                  >
                    {gt("Delete")}
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </SetupDraftContext>
  );
}

/** Added and removed at once: a file is copied into the knight's folder as soon as it is picked. */
function Knowledge({ bot, bots }: { readonly bot: Bot; readonly bots: ReadonlyArray<Bot> }) {
  const [entries, setEntries] = useState<ReadonlyArray<BotKnowledgeEntry>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads what is attached, again after each change
  useEffect(() => {
    if (busy) return;
    let active = true;
    listBotKnowledge(bot.id)
      .then((result) => {
        if (active) setEntries(result);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorText(cause));
      });
    return () => {
      active = false;
    };
  }, [bot.id, bots, busy]);

  const act = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    let worked = true;
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause));
      worked = false;
    }
    setBusy(false);
    return worked;
  };

  return (
    <>
      <KnowledgeField
        things={entries.map((entry) => ({ key: entry.id, name: entry.title }))}
        busy={busy}
        onAddText={(text) =>
          act(() =>
            isLikelyUrl(text)
              ? addBotKnowledgeLink({ id: bot.id, url: text, snapshot: true })
              : addBotKnowledgeFolder({ id: bot.id, path: text }),
          )
        }
        onAddFiles={(files) =>
          void act(async () => {
            for (const file of files) {
              const problem = validateKnowledgeFileSize(file.size);
              if (problem !== null) throw new Error(`${file.name}: ${problem}`);
              const kind = classifyUploadKind(file);
              await addBotKnowledgeFile({
                id: bot.id,
                fileName: file.name,
                contentBase64: await fileToBase64(file),
                kind,
                title: file.name,
                ...(file.type ? { mimeType: file.type } : {}),
                ...(kind === "image" ? { tag: "reference" } : {}),
              });
            }
          })
        }
        onRemove={(key) => void act(() => deleteBotKnowledge(bot.id, key))}
      />
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </>
  );
}
