import type {
  Bot,
  BotHomeFile,
  BotLimits,
  BotNotificationPolicy,
  BotNotificationTone,
} from "@kingscode/protocol";
import type { ModelSelection } from "@kingscode/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  PlusIcon,
  SparkleIcon,
  SpeakerHighIcon,
  XIcon,
} from "@phosphor-icons/react";
import { Activity, createContext, use, useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { knightLook, sameKnightLook } from "../knights/knightLook.logic";
import { KnightWardrobe } from "../knights/KnightWardrobe";
import { BotCapabilityMatrix } from "./BotCapabilityMatrix";
import { BotKnowledgeSection } from "./BotKnowledgeSection";
import { BotModelPicker } from "./BotModelPicker";
import { modelSelectionFromTask, taskModelSelection } from "./botModel.logic";
import { BotSkillsSection } from "./BotSkillsSection";
import { BotTestDrivePanel } from "./BotTestDrivePanel";
import { BotTriggersTab } from "./BotTriggersTab";
import { resolveBotAvatar } from "./botAvatar.logic";
import {
  appendInstructionRule,
  QUICK_RULE_CHIPS,
  sharpenInstructions,
} from "./botQuickDraft.logic";
import {
  addMemoryNote,
  parseMemoryNotes,
  parseSoulSections,
  removeMemoryNote,
  serializeSoulSections,
  type SoulSections,
} from "./botSetup.logic";
import { BOT_NOTIFICATION_TONES, playBotTone, toneLabel } from "./botSounds";
import { readBotHome, updateBot, writeBotHome } from "./useBots";

/** The most backup models a bot may keep; the daemon refuses more. */
const MAX_BACKUPS = 3;

export const BOT_SETUP_SECTIONS = [
  { id: "profile", label: msg("Profile") },
  { id: "instructions", label: msg("Instructions") },
  { id: "schedule", label: msg("Schedule") },
  { id: "notifications", label: msg("Notifications") },
  { id: "memory", label: msg("Memory") },
  { id: "skills", label: msg("Skills & guides") },
  { id: "knowledge", label: msg("Knowledge") },
  { id: "permissions", label: msg("Access") },
  { id: "brain", label: msg("AI model") },
  { id: "limits", label: msg("Safety") },
] as const;

export type BotSetupSectionId = (typeof BOT_SETUP_SECTIONS)[number]["id"];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function modelSelectionsEqual(a: ModelSelection, b: ModelSelection): boolean {
  if (a.instanceId !== b.instanceId || a.model !== b.model) return false;
  const optsA = a.options ?? [];
  const optsB = b.options ?? [];
  if (optsA.length !== optsB.length) return false;
  return optsA.every(
    (opt, index) => opt.id === optsB[index]?.id && opt.value === optsB[index]?.value,
  );
}

interface SetupDraftEntry {
  readonly label: string;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly save: () => Promise<boolean>;
  readonly discard: () => void;
}

interface SetupDraftSnapshot {
  readonly dirtyIds: ReadonlyArray<BotSetupSectionId>;
  readonly labelsById: Readonly<Partial<Record<BotSetupSectionId, string>>>;
  readonly anySaving: boolean;
}

export const EMPTY_DRAFT_SNAPSHOT: SetupDraftSnapshot = {
  dirtyIds: [],
  labelsById: {},
  anySaving: false,
};

/** Gathers what is not saved yet from every editor in it, so one button can save them all. */
export function createSetupDraftRegistry() {
  const entries = new Map<BotSetupSectionId, SetupDraftEntry>();
  const listeners = new Set<() => void>();
  let snapshot: SetupDraftSnapshot = EMPTY_DRAFT_SNAPSHOT;

  const rebuild = () => {
    const dirtyIds: BotSetupSectionId[] = [];
    const labelsById: Partial<Record<BotSetupSectionId, string>> = {};
    let anySaving = false;
    for (const [id, entry] of entries) {
      if (entry.dirty) {
        dirtyIds.push(id);
        labelsById[id] = entry.label;
      }
      if (entry.saving) anySaving = true;
    }
    snapshot = { dirtyIds, labelsById, anySaving };
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    set: (id: BotSetupSectionId, entry: SetupDraftEntry) => {
      const prev = entries.get(id);
      entries.set(id, entry);
      if (
        prev === undefined ||
        prev.dirty !== entry.dirty ||
        prev.saving !== entry.saving ||
        prev.label !== entry.label
      ) {
        rebuild();
      }
    },
    remove: (id: BotSetupSectionId) => {
      if (entries.delete(id)) rebuild();
    },
    /** Resolves to whether everything was saved. */
    saveAll: async () => {
      let saved = true;
      for (const entry of entries.values()) {
        if (entry.dirty && !(await entry.save())) saved = false;
      }
      return saved;
    },
    discardAll: () => {
      for (const entry of entries.values()) {
        if (entry.dirty) entry.discard();
      }
    },
  };
}

type SetupDraftRegistry = ReturnType<typeof createSetupDraftRegistry>;

export const SetupDraftContext = createContext<SetupDraftRegistry | null>(null);

function useRegisterSetupDraft(id: BotSetupSectionId, entry: SetupDraftEntry) {
  const registry = use(SetupDraftContext);
  const latestRef = useRef(entry);
  // Keep latest callbacks accessible without re-subscribing listeners on every keystroke.
  latestRef.current = entry;

  useEffect(() => {
    if (registry === null) return;
    registry.set(id, {
      label: entry.label,
      dirty: entry.dirty,
      saving: entry.saving,
      save: () => latestRef.current.save(),
      discard: () => latestRef.current.discard(),
    });
  }, [registry, id, entry.label, entry.dirty, entry.saving]);

  useEffect(() => {
    if (registry === null) return;
    return () => {
      registry.remove(id);
    };
  }, [registry, id]);
}

/** Settings shows one section at a time and keeps the drafts of the others. */
export function BotSetupSections({
  bot,
  bots,
  section,
}: {
  readonly bot: Bot;
  readonly bots: ReadonlyArray<Bot>;
  readonly section?: BotSetupSectionId;
}) {
  const gt = useGT();
  const sections = {
    profile: <ProfileSection key={bot.id} bot={bot} />,
    instructions: <InstructionsSection key={bot.id} bot={bot} />,
    schedule: (
      <SettingsSection id="bot-setup-schedule" title={gt("When it works")} variant="plain">
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          {gt(
            "Pick a schedule or event so this knight checks in automatically. Without one, it only works when you ask.",
          )}
        </p>
        <BotTriggersTab bot={bot} bots={bots} embedded />
      </SettingsSection>
    ),
    notifications: <NotificationsSection bot={bot} />,
    memory: <MemorySection botId={bot.id} />,
    skills: <BotSkillsSection bot={bot} bots={bots} />,
    knowledge: <BotKnowledgeSection bot={bot} bots={bots} />,
    permissions: <BotCapabilityMatrix bot={bot} />,
    brain: <BrainSection key={bot.id} bot={bot} />,
    limits: <LimitsSection key={bot.id} bot={bot} />,
  };
  // Keep drafts when switching sections, without loading editors before they are opened.
  const [opened, setOpened] = useState([section]);
  if (section && !opened.includes(section)) setOpened([...opened, section]);
  return BOT_SETUP_SECTIONS.map(({ id }) =>
    !section || opened.includes(id) ? (
      <Activity key={id} mode={!section || section === id ? "visible" : "hidden"}>
        {sections[id]}
      </Activity>
    ) : null,
  );
}

export function BotHomeFooter({ path }: { readonly path: string }) {
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (cause) => setError(cause.message),
  });
  return (
    <SettingsSection id="bot-setup-files" title={gt("Files on your computer")}>
      <div className="space-y-2.5 px-3 py-4 sm:px-4">
        <p className="text-xs text-muted-foreground">
          {gt("Your knight's instructions, guides, and notes are stored in this folder.")}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="max-w-full rounded-lg border border-border/70 bg-muted/45 px-3 py-1.5 font-mono text-xs break-all">
            {path}
          </code>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setError(null);
              copyToClipboard(path);
            }}
          >
            {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            {isCopied ? gt("Copied") : gt("Copy path")}
          </Button>
        </div>
        {error === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    </SettingsSection>
  );
}

function SaveRow({
  saving,
  dirty = true,
  error,
  onSave,
}: {
  readonly saving: boolean;
  readonly dirty?: boolean;
  readonly error: string | null;
  readonly onSave: () => void;
}) {
  const gt = useGT();
  const hasUnifiedBar = use(SetupDraftContext) !== null;
  if (hasUnifiedBar) {
    return error === null ? null : (
      <p role="alert" className="pt-1 text-xs text-destructive">
        {error}
      </p>
    );
  }
  return (
    <div className="flex flex-wrap items-center justify-end gap-3 pt-1">
      {error === null ? null : (
        <p role="alert" className="mr-auto text-xs text-destructive">
          {error}
        </p>
      )}
      <Button size="sm" disabled={saving || !dirty} onClick={onSave}>
        {saving ? gt("Saving…") : gt("Save")}
      </Button>
    </div>
  );
}

function ProfileSection({ bot }: { readonly bot: Bot }) {
  const gt = useGT();
  const savedAvatar = resolveBotAvatar(bot.avatar, bot.id);
  const [name, setName] = useState(bot.name);
  const [purpose, setPurpose] = useState(bot.purpose);
  const savedLook = knightLook(bot);
  const [look, setLook] = useState(savedLook);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty =
    name.trim() !== bot.name ||
    purpose.trim() !== bot.purpose ||
    !sameKnightLook(look, savedLook);

  const save = async (): Promise<boolean> => {
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setError(gt("Give the knight a name."));
      return false;
    }
    setSaving(true);
    setSaved(false);
    setError(null);
    let ok = false;
    try {
      await updateBot({
        id: bot.id,
        name: trimmed,
        purpose: purpose.trim(),
        avatar: { ...savedAvatar, knight: look },
      });
      setSaved(true);
      ok = true;
    } catch (cause) {
      setError(errorText(cause));
    }
    setSaving(false);
    return ok;
  };

  const discard = () => {
    setName(bot.name);
    setPurpose(bot.purpose);
    setLook(savedLook);
    setError(null);
    setSaved(false);
  };

  useRegisterSetupDraft("profile", {
    label: gt("Profile & look"),
    dirty,
    saving,
    save,
    discard,
  });

  return (
    <SettingsSection
      id="bot-setup-profile"
      title={gt("Profile & look")}
      titleAction={<HomeFileStatus dirty={dirty} saved={saved} />}
    >
      <div className="space-y-5 px-3 py-4 sm:px-4">
        <div className="space-y-4">
          <label className="grid gap-1.5" htmlFor="bot-setup-name">
            <span className="text-sm font-medium">{gt("Name")}</span>
            <Input
              id="bot-setup-name"
              value={name}
              autoComplete="off"
              onChange={(event) => {
                setSaved(false);
                setName(event.target.value);
              }}
            />
          </label>
          <label className="grid gap-1.5" htmlFor="bot-setup-purpose">
            <span className="text-sm font-medium">{gt("What it's for")}</span>
            <Textarea
              id="bot-setup-purpose"
              rows={2}
              value={purpose}
              placeholder={gt("One sentence, shown on its card.")}
              onChange={(event) => {
                setSaved(false);
                setPurpose(event.target.value);
              }}
            />
          </label>
        </div>

        <div className="border-t border-border/50 pt-4">
          <p className="mb-3 text-sm font-medium">{gt("Appearance")}</p>
          <KnightWardrobe
            value={look}
            onChange={(next) => {
              setSaved(false);
              setLook(next);
            }}
            disabled={saving}
          />
        </div>

        <SaveRow saving={saving} dirty={dirty} error={error} onSave={() => void save()} />
      </div>
    </SettingsSection>
  );
}

export function useBotHomeFile(botId: string, file: BotHomeFile) {
  const gt = useGT();
  const [savedContent, setSavedContent] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads the bot's home file when the editor opens
  useEffect(() => {
    let active = true;
    readBotHome(botId, file)
      .then((result) => {
        if (active) setSavedContent(result.content);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorText(cause));
      });
    return () => {
      active = false;
    };
  }, [botId, file, attempt]);

  const retry = () => {
    setError(null);
    setAttempt((current) => current + 1);
  };

  const clearError = () => setError(null);

  const save = async (edit: string | ((latest: string) => string | null)) => {
    if (savedContent === null || saving) return false;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      let next: string;
      if (typeof edit === "string") {
        next = edit;
      } else {
        const { content: latest } = await readBotHome(botId, file);
        const updated = edit(latest);
        if (updated === null) {
          setSavedContent(latest);
          setError(
            file === "memory"
              ? gt("Memory changed on disk. Review it before trying again.")
              : gt(
                  "These instructions were changed elsewhere. Save again to replace them with yours.",
                ),
          );
          setSaving(false);
          return false;
        }
        next = updated;
      }
      await writeBotHome(botId, file, next);
      setSavedContent(next);
      setSaved(true);
    } catch (cause) {
      setError(errorText(cause));
      setSaving(false);
      return false;
    }
    setSaving(false);
    return true;
  };

  return { savedContent, saving, saved, error, retry, clearError, save };
}

function HomeFileStatus({ dirty, saved }: { readonly dirty: boolean; readonly saved: boolean }) {
  const gt = useGT();
  return (
    <span
      role="status"
      className="ml-1.5 inline-flex items-center gap-1 text-xs text-muted-foreground"
    >
      {dirty ? (
        gt("Unsaved changes")
      ) : saved ? (
        <>
          <CheckIcon className="size-3.5 text-success" />
          {gt("Saved")}
        </>
      ) : null}
    </span>
  );
}

function HomeFileLoading({
  error,
  onRetry,
}: {
  readonly error: string | null;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  return error === null ? (
    <p role="status" className="text-xs text-muted-foreground">
      {gt("Loading…")}
    </p>
  ) : (
    <div className="flex items-center justify-between gap-2">
      <p role="alert" className="text-xs text-destructive">
        {error}
      </p>
      <Button size="xs" variant="outline" onClick={onRetry}>
        {gt("Retry")}
      </Button>
    </div>
  );
}

const SOUL_FIELDS = [
  { key: "purpose", label: msg("What it does") },
  { key: "howIWork", label: msg("How it works") },
  { key: "rules", label: msg("Boundaries (what not to do)") },
  { key: "style", label: msg("Tone & style") },
] as const;

function InstructionsSection({ bot }: { readonly bot: Bot }) {
  const gt = useGT();
  const messages = useMessages();
  const file = useBotHomeFile(bot.id, "soul");
  const [mode, setMode] = useState<"structured" | "raw">("structured");
  const [draft, setDraft] = useState<{ raw: string } | { sections: SoulSections } | null>(null);
  const sections =
    draft && "sections" in draft
      ? draft.sections
      : parseSoulSections(draft?.raw ?? file.savedContent ?? "");
  const content = draft && "raw" in draft ? draft.raw : serializeSoulSections(sections);
  const dirty = file.savedContent !== null && content !== file.savedContent;

  const saveInstructions = async (): Promise<boolean> => {
    const ok = await file.save((latest) => {
      const saved = file.savedContent ?? "";
      if (latest === saved) return content;
      // Importing a skill adds a summary to the end; keep it after this edit.
      const base = saved.trimEnd();
      return latest.startsWith(`${base}\n`)
        ? `${content.trimEnd()}${latest.slice(base.length)}`
        : null;
    });
    if (ok) setDraft(null);
    return ok;
  };

  const discard = () => {
    setDraft(null);
    file.clearError();
  };

  useRegisterSetupDraft("instructions", {
    label: gt("Instructions"),
    dirty,
    saving: file.saving,
    save: saveInstructions,
    discard,
  });

  const handleAutoFill = () => {
    const sharpened = sharpenInstructions({
      name: bot.name,
      purpose: bot.purpose,
      existingSoul: content,
    });
    if (mode === "raw") {
      setDraft({ raw: sharpened });
    } else {
      setDraft({ sections: parseSoulSections(sharpened) });
    }
  };

  const handleAddRuleChip = (rule: string) => {
    const updated = appendInstructionRule(content, rule);
    if (mode === "raw") {
      setDraft({ raw: updated });
    } else {
      setDraft({ sections: parseSoulSections(updated) });
    }
  };

  return (
    <div className="space-y-4">
      <SettingsSection
        id="bot-setup-instructions"
        title={gt("Instructions")}
        titleAction={<HomeFileStatus dirty={dirty} saved={file.saved} />}
        headerAction={
          <ToggleGroup
            aria-label={gt("Instructions editor")}
            value={[mode]}
            onValueChange={([next]) => {
              if (next === "raw" || next === "structured") setMode(next);
            }}
          >
            <ToggleGroupItem value="structured">{gt("Simple")}</ToggleGroupItem>
            <ToggleGroupItem value="raw">{gt("Markdown")}</ToggleGroupItem>
          </ToggleGroup>
        }
      >
        <div className="space-y-3 px-3 py-4 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              {gt("Tell the knight who it is, how it should help, and any rules to follow.")}
            </p>
            {file.savedContent !== null ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={file.saving}
                onClick={handleAutoFill}
              >
                <SparkleIcon aria-hidden="true" className="size-3.5 text-primary" />
                {gt("Auto-fill from role")}
              </Button>
            ) : null}
          </div>
          {file.savedContent === null ? (
            <HomeFileLoading error={file.error} onRetry={file.retry} />
          ) : (
            <>
              {mode === "raw" ? (
                <Textarea
                  aria-label={gt("Instructions Markdown")}
                  className="min-h-56 font-mono text-xs"
                  value={content}
                  disabled={file.saving}
                  onChange={(event) => setDraft({ raw: event.target.value })}
                />
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-1.5" aria-label={gt("Quick rules")}>
                    {QUICK_RULE_CHIPS.map((rule) => {
                      const included = content.toLowerCase().includes(rule.toLowerCase());
                      return (
                        <button
                          key={rule}
                          type="button"
                          disabled={file.saving || included}
                          aria-pressed={included}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
                            included
                              ? "border-primary/35 bg-primary/[0.08] font-medium text-foreground"
                              : "border-border/70 bg-card/60 text-muted-foreground hover:border-foreground/25 hover:text-foreground",
                          )}
                          onClick={() => handleAddRuleChip(rule)}
                        >
                          {included ? (
                            <CheckIcon aria-hidden="true" className="size-3 text-primary" />
                          ) : (
                            <PlusIcon aria-hidden="true" className="size-3" />
                          )}
                          <span>{rule}</span>
                        </button>
                      );
                    })}
                  </div>
                  {sections.hasCustomSections ? (
                    <p className="rounded-lg border border-border/60 bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
                      {gt(
                        "Extra custom notes are preserved. Switch to Markdown to edit the full file.",
                      )}
                    </p>
                  ) : null}
                  {SOUL_FIELDS.map((field) => (
                    <label key={field.key} className="grid gap-1.5 text-sm font-medium">
                      {messages(field.label)}
                      <Textarea
                        rows={2}
                        value={sections[field.key]}
                        disabled={file.saving}
                        onChange={(event) =>
                          setDraft({ sections: { ...sections, [field.key]: event.target.value } })
                        }
                      />
                    </label>
                  ))}
                </div>
              )}
              <SaveRow
                saving={file.saving}
                dirty={dirty}
                error={file.error}
                onSave={() => void saveInstructions()}
              />
            </>
          )}
        </div>
      </SettingsSection>

      <BotTestDrivePanel
        bot={bot}
        hasUnsavedInstructions={dirty}
        onSaveInstructionsFirst={saveInstructions}
      />
    </div>
  );
}

export function MemorySection({ botId }: { readonly botId: string }) {
  const gt = useGT();
  const file = useBotHomeFile(botId, "memory");
  const [mode, setMode] = useState<"notes" | "raw">("notes");
  const [draft, setDraft] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const content = draft ?? file.savedContent ?? "";
  const parsed = parseMemoryNotes(content);
  const dirty = file.savedContent !== null && content !== file.savedContent;

  const saveRaw = async (): Promise<boolean> => {
    const ok = await file.save((latest) => (latest === file.savedContent ? content : null));
    if (ok) setDraft(null);
    return ok;
  };

  const discard = () => {
    setDraft(null);
    file.clearError();
  };

  useRegisterSetupDraft("memory", {
    label: gt("Memory"),
    dirty,
    saving: file.saving,
    save: saveRaw,
    discard,
  });

  const remember = async () => {
    if (!note.trim()) return;
    const saved = await file.save((latest) => {
      if (dirty && latest !== file.savedContent) return null;
      return addMemoryNote(dirty ? content : latest, note);
    });
    if (saved) {
      setDraft(null);
      setNote("");
    }
  };

  const forget = async (index: number) => {
    const saved = await file.save((latest) => {
      if (dirty && latest !== file.savedContent) return null;
      if (!dirty && latest !== file.savedContent) {
        const latestNotes = parseMemoryNotes(latest).notes;
        if (
          latestNotes.length !== parsed.notes.length ||
          latestNotes.some((entry, at) => entry !== parsed.notes[at])
        )
          return null;
      }
      return removeMemoryNote(dirty ? content : latest, index);
    });
    if (saved) setDraft(null);
  };

  return (
    <SettingsSection
      id="bot-setup-memory"
      title={gt("Memory")}
      titleAction={<HomeFileStatus dirty={dirty} saved={file.saved} />}
      headerAction={
        <ToggleGroup
          aria-label={gt("Memory editor")}
          value={[mode]}
          onValueChange={([next]) => {
            if (next === "raw" || next === "notes") setMode(next);
          }}
        >
          <ToggleGroupItem value="notes">{gt("List")}</ToggleGroupItem>
          <ToggleGroupItem value="raw">{gt("Markdown")}</ToggleGroupItem>
        </ToggleGroup>
      }
    >
      <div className="space-y-3 px-3 py-4 sm:px-4">
        <p className="text-xs text-muted-foreground">
          {gt(
            "Notes your knight remembers between conversations so you don't have to repeat yourself.",
          )}
        </p>
        {file.savedContent === null ? (
          <HomeFileLoading error={file.error} onRetry={file.retry} />
        ) : (
          <>
            {mode === "raw" ? (
              <Textarea
                aria-label={gt("Memory Markdown")}
                className="min-h-48 font-mono text-xs"
                value={content}
                disabled={file.saving}
                onChange={(event) => setDraft(event.target.value)}
              />
            ) : (
              <>
                {parsed.notes.length > 0 ? (
                  <ul className="space-y-1.5">
                    {parsed.notes.map((entry, index) => (
                      <li
                        key={`${parsed.noteLines[index]}:${entry}`}
                        className="flex items-center justify-between gap-3 rounded-xl border border-border/65 bg-muted/30 py-1 pr-1.5 pl-3 text-sm"
                      >
                        <span className="min-w-0 break-words">{entry}</span>
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={gt("Remove note: {note}", { note: entry })}
                          disabled={file.saving}
                          onClick={() => void forget(index)}
                        >
                          <XIcon className="size-3.5" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">{gt("No notes yet.")}</p>
                )}
                {dirty ? (
                  <p className="text-xs text-muted-foreground">
                    {gt("Adding or removing a note also saves your Markdown changes.")}
                  </p>
                ) : null}
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void remember();
                  }}
                >
                  <Input
                    aria-label={gt("New memory note")}
                    className="min-w-40 flex-1"
                    value={note}
                    autoComplete="off"
                    placeholder={gt("Add something to remember…")}
                    readOnly={file.saving}
                    onChange={(event) => setNote(event.target.value)}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="outline"
                    disabled={file.saving || !note.trim()}
                    className="self-center"
                  >
                    <PlusIcon className="size-3.5" />
                    {file.saving ? gt("Saving…") : gt("Remember")}
                  </Button>
                </form>
              </>
            )}
            {mode === "raw" || dirty ? (
              <SaveRow
                saving={file.saving}
                dirty={dirty}
                error={file.error}
                onSave={() => void saveRaw()}
              />
            ) : file.error === null ? null : (
              <p role="alert" className="text-xs text-destructive">
                {file.error}
              </p>
            )}
          </>
        )}
      </div>
    </SettingsSection>
  );
}

/** The bot's main model with its reasoning level, and the backups it switches to at a limit. */
function BrainSection({ bot }: { readonly bot: Bot }) {
  const gt = useGT();
  const savedMain = modelSelectionFromTask(bot.modelSelection);
  const savedBackups = bot.fallback.models.map(modelSelectionFromTask);
  const [main, setMain] = useState<ModelSelection>(() => savedMain);
  const [backups, setBackups] = useState<ReadonlyArray<ModelSelection>>(() => savedBackups);
  const [waitForReset, setWaitForReset] = useState(bot.fallback.waitForReset);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty =
    !modelSelectionsEqual(main, savedMain) ||
    waitForReset !== bot.fallback.waitForReset ||
    backups.length !== savedBackups.length ||
    backups.some((entry, index) => {
      const target = savedBackups[index];
      return target === undefined || !modelSelectionsEqual(entry, target);
    });

  const save = async (): Promise<boolean> => {
    setSaving(true);
    setSaved(false);
    setError(null);
    let ok = false;
    try {
      await updateBot({
        id: bot.id,
        modelSelection: taskModelSelection(main),
        fallback: { models: backups.map(taskModelSelection), waitForReset },
      });
      setSaved(true);
      ok = true;
    } catch (cause) {
      setError(errorText(cause));
    }
    setSaving(false);
    return ok;
  };

  const discard = () => {
    setMain(savedMain);
    setBackups(savedBackups);
    setWaitForReset(bot.fallback.waitForReset);
    setError(null);
    setSaved(false);
  };

  useRegisterSetupDraft("brain", {
    label: gt("AI model"),
    dirty,
    saving,
    save,
    discard,
  });

  const move = (index: number, by: -1 | 1) => {
    setSaved(false);
    setBackups((current) => {
      const target = index + by;
      const moving = current[index];
      const other = current[target];
      if (moving === undefined || other === undefined) return current;
      const next = [...current];
      next[index] = other;
      next[target] = moving;
      return next;
    });
  };

  return (
    <SettingsSection
      id="bot-setup-brain"
      title={gt("AI model")}
      titleAction={<HomeFileStatus dirty={dirty} saved={saved} />}
    >
      <div className="space-y-5 px-3 py-4 sm:px-4">
        <div className="grid gap-1.5">
          <span className="text-sm font-medium">{gt("Main model")}</span>
          <p className="text-xs text-muted-foreground">
            {gt("The model the knight thinks with, and how hard it thinks.")}
          </p>
          <BotModelPicker
            value={main}
            onChange={(next) => {
              setSaved(false);
              setMain(next);
            }}
            ariaLabel={gt("Main model")}
          />
        </div>

        <div className="grid gap-2">
          <span className="text-sm font-medium">{gt("Backup models")}</span>
          <p className="text-xs text-muted-foreground">
            {gt(
              "When a model reaches its usage limit, the knight carries on with the next one here, then goes back to its main model once the limit resets.",
            )}
          </p>
          {backups.length === 0 ? null : (
            <ol className="grid gap-2">
              {backups.map((backup, index) => (
                <li
                  key={index}
                  className="flex flex-wrap items-center gap-2 rounded-xl border px-2.5 py-2"
                >
                  <span className="w-5 text-xs text-muted-foreground tabular-nums">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <BotModelPicker
                      value={backup}
                      ariaLabel={gt("Backup model {number}", { number: index + 1 })}
                      onChange={(next) => {
                        setSaved(false);
                        setBackups((current) =>
                          current.map((entry, at) => (at === index ? next : entry)),
                        );
                      }}
                    />
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Move up")}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon className="size-3.5" />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Move down")}
                    disabled={index === backups.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon className="size-3.5" />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Remove backup")}
                    onClick={() => {
                      setSaved(false);
                      setBackups((current) => current.filter((_, at) => at !== index));
                    }}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </li>
              ))}
            </ol>
          )}
          {backups.length >= MAX_BACKUPS ? null : (
            <Button
              size="sm"
              variant="outline"
              className="justify-self-start"
              onClick={() => {
                setSaved(false);
                setBackups((current) => [...current, main]);
              }}
            >
              <PlusIcon className="size-3.5" />
              {gt("Add a backup model")}
            </Button>
          )}
        </div>

        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium">{gt("Wait when every model is out")}</p>
            <p className="text-xs text-muted-foreground">
              {gt(
                "If all of them hit their limits, wait for the first one to reset (up to 6 hours) and finish the job, instead of stopping.",
              )}
            </p>
          </div>
          <Switch
            aria-label={gt("Wait when every model is out")}
            checked={waitForReset}
            onCheckedChange={(checked) => {
              setSaved(false);
              setWaitForReset(Boolean(checked));
            }}
          />
        </div>
        <SaveRow saving={saving} dirty={dirty} error={error} onSave={() => void save()} />
      </div>
    </SettingsSection>
  );
}

const NOTIFICATION_FIELDS = [
  {
    key: "taskComplete",
    label: msg("When it finishes a job"),
    description: msg("It tells you what it did."),
  },
  {
    key: "needsYou",
    label: msg("When it needs you"),
    description: msg("It has a question it can't answer itself."),
  },
  {
    key: "couldNotFinish",
    label: msg("When it can't finish"),
    description: msg("A run failed or stopped short."),
  },
  {
    key: "native",
    label: msg("Desktop notifications"),
    description: msg("Also show them with your computer's own notifications."),
  },
] as const;

export function NotificationsSection({ bot }: { readonly bot: Bot }) {
  const gt = useGT();
  const messages = useMessages();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (notifications: BotNotificationPolicy) => {
    setSaving(true);
    setError(null);
    try {
      await updateBot({ id: bot.id, notifications });
    } catch (cause) {
      setError(errorText(cause));
    }
    setSaving(false);
  };

  return (
    <SettingsSection id="bot-setup-notifications" title={gt("Notifications")}>
      <div className="divide-y divide-border/50">
        {NOTIFICATION_FIELDS.map((field) => (
          <div
            key={field.key}
            className="flex items-center justify-between gap-4 px-3 py-3 sm:px-4"
          >
            <div className="min-w-0">
              <p className="text-sm font-medium">{messages(field.label)}</p>
              <p className="text-xs text-muted-foreground">{messages(field.description)}</p>
            </div>
            <Switch
              aria-label={messages(field.label)}
              checked={bot.notifications[field.key]}
              disabled={saving}
              onCheckedChange={(checked) =>
                void save({ ...bot.notifications, [field.key]: Boolean(checked) })
              }
            />
          </div>
        ))}
        <div className="flex flex-wrap items-center justify-between gap-4 px-3 py-3 sm:px-4">
          <div className="min-w-0">
            <p className="text-sm font-medium">{gt("Sound")}</p>
            <p className="text-xs text-muted-foreground">
              {gt("Play a sound when this knight notifies you.")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {bot.notifications.sound ? (
              <>
                <Select
                  value={bot.notifications.tone}
                  onValueChange={(value) => {
                    const tone = BOT_NOTIFICATION_TONES.find((candidate) => candidate === value);
                    if (tone === undefined) return;
                    playBotTone(tone);
                    void save({ ...bot.notifications, tone });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt("Notification sound")} disabled={saving}>
                    <SelectValue>
                      {(value: string | null) =>
                        toneLabel(
                          (value ?? bot.notifications.tone) as BotNotificationTone,
                          messages,
                        )
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {BOT_NOTIFICATION_TONES.map((tone) => (
                      <SelectItem key={tone} value={tone}>
                        {toneLabel(tone, messages)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt("Play sound")}
                  onClick={() => playBotTone(bot.notifications.tone)}
                >
                  <SpeakerHighIcon className="size-4" />
                </Button>
              </>
            ) : null}
            <Switch
              aria-label={gt("Sound")}
              checked={bot.notifications.sound}
              disabled={saving}
              onCheckedChange={(checked) => {
                if (checked) playBotTone(bot.notifications.tone);
                void save({ ...bot.notifications, sound: Boolean(checked) });
              }}
            />
          </div>
        </div>
      </div>
      {error === null ? null : (
        <p role="alert" className="px-3 pt-2 text-xs text-destructive sm:px-4">
          {error}
        </p>
      )}
    </SettingsSection>
  );
}

const LIMIT_FIELDS = [
  {
    key: "maxRunsPerHour",
    label: msg("Runs per hour"),
    description: msg("Stops a busy trigger from running it over and over. 0 means no limit."),
    toInput: (value: number) => value,
    fromInput: (value: number) => value,
  },
  {
    key: "maxRuntimeSeconds",
    label: msg("Longest run, in minutes"),
    description: msg("A run that takes longer is stopped."),
    toInput: (value: number) => Math.round(value / 60),
    fromInput: (value: number) => value * 60,
  },
  {
    key: "maxConcurrentRuns",
    label: msg("Runs at the same time"),
    description: msg("0 means no limit."),
    toInput: (value: number) => value,
    fromInput: (value: number) => value,
  },
  {
    key: "stopAfterConsecutiveFailures",
    label: msg("Pause after this many failures in a row"),
    description: msg("0 never pauses it."),
    toInput: (value: number) => value,
    fromInput: (value: number) => value,
  },
] as const;

function buildLimitDrafts(limits: BotLimits): Readonly<Record<string, string>> {
  return Object.fromEntries(
    LIMIT_FIELDS.map((field) => [field.key, String(field.toInput(limits[field.key]))]),
  );
}

export function LimitsSection({ bot }: { readonly bot: Bot }) {
  const gt = useGT();
  const messages = useMessages();
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>(() =>
    buildLimitDrafts(bot.limits),
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = LIMIT_FIELDS.some(
    (field) => (drafts[field.key] ?? "") !== String(field.toInput(bot.limits[field.key])),
  );

  const save = async (): Promise<boolean> => {
    const next: { -readonly [K in keyof BotLimits]: number } = { ...bot.limits };
    for (const field of LIMIT_FIELDS) {
      const value = Number(drafts[field.key]);
      if (!Number.isInteger(value) || value < 0) {
        setError(gt("Use whole numbers, 0 or more."));
        return false;
      }
      next[field.key] = field.fromInput(value);
    }
    setSaving(true);
    setSaved(false);
    setError(null);
    let ok = false;
    try {
      await updateBot({ id: bot.id, limits: next });
      setSaved(true);
      ok = true;
    } catch (cause) {
      setError(errorText(cause));
    }
    setSaving(false);
    return ok;
  };

  const discard = () => {
    setDrafts(buildLimitDrafts(bot.limits));
    setError(null);
    setSaved(false);
  };

  useRegisterSetupDraft("limits", {
    label: gt("Safety limits"),
    dirty,
    saving,
    save,
    discard,
  });

  return (
    <SettingsSection
      id="bot-setup-limits"
      title={gt("Safety limits")}
      titleAction={<HomeFileStatus dirty={dirty} saved={saved} />}
    >
      <div className="space-y-4 px-3 py-4 sm:px-4">
        <p className="text-xs text-muted-foreground">
          {gt("Set guardrails on how often and how long this knight can run.")}
        </p>
        <div className="space-y-3">
          {LIMIT_FIELDS.map((field) => (
            <label
              key={field.key}
              htmlFor={`bot-limit-${field.key}`}
              className="flex flex-wrap items-center justify-between gap-3"
            >
              <span className="min-w-0">
                <span className="block text-sm font-medium">{messages(field.label)}</span>
                <span className="block text-xs text-muted-foreground">
                  {messages(field.description)}
                </span>
              </span>
              <Input
                id={`bot-limit-${field.key}`}
                type="number"
                min={0}
                className="w-24"
                value={drafts[field.key] ?? ""}
                onChange={(event) => {
                  setSaved(false);
                  setDrafts((current) => ({ ...current, [field.key]: event.target.value }));
                }}
              />
            </label>
          ))}
        </div>
        <SaveRow saving={saving} dirty={dirty} error={error} onSave={() => void save()} />
      </div>
    </SettingsSection>
  );
}

