import type {
  Bot,
  BotDiscoverableSkill,
  BotSkill,
  BotSkillImportPreview,
} from "@kingscode/protocol";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CaretDownIcon,
  FileTextIcon,
  GlobeIcon,
  PlusIcon,
  SparkleIcon,
  TrashIcon,
  UploadSimpleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { isValidSkillFileName, normalizeSkillFileName } from "./botSetup.logic";
import {
  deleteBotSkill,
  importSkillToBot,
  listBotSkills,
  listDiscoverableSkills,
  previewBotSkillImport,
  writeBotSkill,
} from "./useBots";

/** Turns a file name like `status-brief.md` into a friendly title like `Status brief`. */
function friendlyGuideTitle(fileName: string): string {
  const stem = fileName.replace(/\.md$/i, "").replace(/-/g, " ").trim();
  if (stem.length === 0) return fileName;
  return stem.charAt(0).toUpperCase() + stem.slice(1);
}

export function BotSkillsSection({
  bot,
  bots,
}: {
  readonly bot: Bot;
  readonly bots: ReadonlyArray<Bot>;
}) {
  const gt = useGT();
  const [skills, setSkills] = useState<ReadonlyArray<BotSkill> | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [newGuide, setNewGuide] = useState<{ name: string; content: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [importerOpen, setImporterOpen] = useState(false);
  const [importerTab, setImporterTab] = useState<"installed" | "url">("installed");
  const [catalog, setCatalog] = useState<ReadonlyArray<BotDiscoverableSkill> | null>(null);
  const [catalogFilter, setCatalogFilter] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const [urlPreview, setUrlPreview] = useState<{
    readonly url: string;
    readonly data: BotSkillImportPreview;
  } | null>(null);
  const [appendToSoul, setAppendToSoul] = useState(false);

  const MAX_GUIDE_BYTES = 64 * 1024;

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- loads installed local skills when the importer opens
  useEffect(() => {
    if (!importerOpen || importerTab !== "installed") return;
    let active = true;
    listDiscoverableSkills()
      .then((list) => {
        if (active) setCatalog(list);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, [importerOpen, importerTab]);

  const installSkill = async (input: { sourcePath?: string; sourceUrl?: string }) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const result = await importSkillToBot({
        id: bot.id,
        ...input,
        appendToSoul,
      });
      setSkills((current) =>
        [...(current ?? []).filter((skill) => skill.name !== result.skill.name), result.skill].sort(
          (a, b) => a.name.localeCompare(b.name),
        ),
      );
      setSelected(result.skill.name);
      setUrlPreview(null);
      setUrlInput("");
      setImporterOpen(false);
      setFeedback(
        result.importedCompanions.length > 0
          ? gt("Installed {name} + {count} companion files", {
              name: friendlyGuideTitle(result.skill.name),
              count: result.importedCompanions.length,
            })
          : gt("Installed {name}", { name: friendlyGuideTitle(result.skill.name) }),
      );
      if (result.warnings.length > 0) setError(result.warnings.join(" · "));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  };

  const loadUrlPreview = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    setUrlPreview(null);
    try {
      const data = await previewBotSkillImport({ sourceUrl: trimmed });
      setUrlPreview({ url: trimmed, data });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  };

  const importFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    const problems: string[] = [];
    const importedFrom = new Map<string, string>();
    for (const file of Array.from(files)) {
      if (!/\.(md|markdown|txt)$/i.test(file.name)) {
        problems.push(
          gt("{name}: only Markdown (.md) or text (.txt) guides can be imported.", {
            name: file.name,
          }),
        );
        continue;
      }
      if (file.size > MAX_GUIDE_BYTES) {
        problems.push(gt("{name} is larger than 64 KB.", { name: file.name }));
        continue;
      }
      const targetName = normalizeSkillFileName(file.name.replace(/\.(md|markdown|txt)$/i, ""));
      if (!isValidSkillFileName(targetName)) {
        problems.push(gt("Could not use file name {name}.", { name: file.name }));
        continue;
      }
      const sameName = importedFrom.get(targetName);
      if (sameName !== undefined) {
        problems.push(
          gt("{name} would replace {other}, which has the same guide name.", {
            name: file.name,
            other: sameName,
          }),
        );
        continue;
      }
      try {
        const written = await writeBotSkill(bot.id, targetName, await file.text());
        importedFrom.set(targetName, file.name);
        setSkills((current) =>
          [...(current ?? []).filter((skill) => skill.name !== written.name), written].sort((a, b) =>
            a.name.localeCompare(b.name),
          ),
        );
        forgetDraft(targetName);
      } catch (cause) {
        problems.push(`${file.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    if (importedFrom.size > 0) {
      setFeedback(
        importedFrom.size === 1
          ? gt("Imported 1 guide")
          : gt("Imported {count} guides", { count: importedFrom.size }),
      );
    }
    if (problems.length > 0) setError(problems.join(" · "));
    setBusy(false);
  };

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- refreshes guides on bot snapshots and after local mutations
  useEffect(() => {
    if (busy) return;
    let active = true;
    listBotSkills(bot.id)
      .then((result) => {
        if (!active) return;
        setSkills(result);
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (active) setLoadError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, [bot.id, bots, busy, loadAttempt]);

  const fileName = normalizeSkillFileName(newGuide?.name ?? "");
  const duplicate = skills?.some((skill) => skill.name === fileName) ?? false;

  const forgetDraft = (name: string) => {
    setDrafts((current) => {
      const next = new Map(current);
      next.delete(name);
      return next;
    });
  };

  const save = async (name: string, content: string, creating = false) => {
    if (busy || !isValidSkillFileName(name)) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      // The write RPC also replaces existing files. Check fresh names before creating one.
      if (creating && (await listBotSkills(bot.id)).some((skill) => skill.name === name)) {
        setError(gt("A guide named {name} already exists.", { name: friendlyGuideTitle(name) }));
        setBusy(false);
        return;
      }
      const written = await writeBotSkill(bot.id, name, content);
      setSkills((current) =>
        [...(current ?? []).filter((skill) => skill.name !== name), written].sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      );
      if (creating) {
        setNewGuide(null);
        setSelected(written.name);
      }
      forgetDraft(name);
      setFeedback(gt("Saved"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  };

  const remove = async (name: string) => {
    if (
      busy ||
      !window.confirm(gt('Delete the guide "{name}"?', { name: friendlyGuideTitle(name) }))
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await deleteBotSkill(bot.id, name);
      setSkills((current) => current?.filter((skill) => skill.name !== name) ?? null);
      setSelected(null);
      forgetDraft(name);
      setFeedback(gt("Guide deleted"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  };

  const filteredCatalog = (catalog ?? []).filter((skill) => {
    const query = catalogFilter.trim().toLowerCase();
    if (!query) return true;
    return (
      skill.name.toLowerCase().includes(query) ||
      (skill.description ?? "").toLowerCase().includes(query)
    );
  });

  return (
    <SettingsSection
      id="bot-setup-skills"
      title={gt("Skills & playbooks")}
      headerAction={
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".md,.markdown,.txt,text/markdown,text/plain"
            multiple
            className="hidden"
            onChange={(event) => {
              void importFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <Button
            size="sm"
            variant={importerOpen ? "secondary" : "ghost"}
            disabled={busy}
            onClick={() => {
              setImporterOpen((open) => !open);
              setError(null);
            }}
          >
            <SparkleIcon className="size-3.5" />
            {gt("Add from Skill")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || skills === null}
            onClick={() => fileInputRef.current?.click()}
          >
            <UploadSimpleIcon className="size-3.5" />
            {gt("Import")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || skills === null || newGuide !== null}
            onClick={() => setNewGuide({ name: "", content: "" })}
          >
            <PlusIcon className="size-3.5" />
            {gt("New guide")}
          </Button>
        </div>
      }
    >
      <div
        className={cn(
          "space-y-3 rounded-xl px-3 py-4 transition-colors sm:px-4",
          dragOver && "bg-primary/6 ring-2 ring-primary/40 ring-inset",
        )}
        onDragOver={(event) => {
          event.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragOver(false);
          void importFiles(event.dataTransfer.files);
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <p className="text-xs text-muted-foreground">
            {gt(
              "Playbooks and imported SKILL.md packs automatically loaded into this knight's instructions.",
            )}
          </p>
          <span
            role="status"
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            {busy ? (
              gt("Saving…")
            ) : feedback ? (
              <>
                <CheckIcon className="size-3.5 text-success" />
                {feedback}
              </>
            ) : null}
          </span>
        </div>
        {importerOpen && (
          <div className="space-y-3 rounded-xl border border-primary/25 bg-muted/25 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <Button
                  size="xs"
                  variant={importerTab === "installed" ? "secondary" : "ghost"}
                  onClick={() => setImporterTab("installed")}
                >
                  {gt("Installed skills")}
                </Button>
                <Button
                  size="xs"
                  variant={importerTab === "url" ? "secondary" : "ghost"}
                  onClick={() => setImporterTab("url")}
                >
                  <GlobeIcon className="size-3" />
                  {gt("From URL")}
                </Button>
              </div>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Close skill importer")}
                onClick={() => setImporterOpen(false)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={appendToSoul}
                onChange={(event) => setAppendToSoul(event.target.checked)}
              />
              {gt("Also summarize into SOUL.md")}
            </label>
            {importerTab === "installed" ? (
              <div className="space-y-2">
                <Input
                  value={catalogFilter}
                  aria-label={gt("Filter installed skills")}
                  placeholder={gt("Filter installed skills…")}
                  className="h-8 text-xs"
                  onChange={(event) => setCatalogFilter(event.target.value)}
                />
                {catalog === null ? (
                  <p className="text-xs text-muted-foreground">{gt("Scanning skills…")}</p>
                ) : filteredCatalog.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {gt("No matching local SKILL.md skills found. Try pasting a URL instead.")}
                  </p>
                ) : (
                  <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                    {filteredCatalog.map((skill) => (
                      <li
                        key={skill.path}
                        className="flex items-start justify-between gap-2 rounded-lg border bg-card p-2"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-xs font-medium">{skill.name}</span>
                            <Badge size="sm" variant="secondary">
                              {skill.family}
                            </Badge>
                            {skill.companionCount > 0 && (
                              <span className="text-2xs text-muted-foreground">
                                {gt("+{count} files", { count: skill.companionCount })}
                              </span>
                            )}
                          </div>
                          {skill.description && (
                            <p className="line-clamp-2 text-2xs text-muted-foreground">
                              {skill.description}
                            </p>
                          )}
                        </div>
                        <Button
                          size="xs"
                          disabled={busy}
                          onClick={() => void installSkill({ sourcePath: skill.path })}
                        >
                          {gt("Install")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <form className="flex gap-2" onSubmit={(event) => void loadUrlPreview(event)}>
                  <Input
                    value={urlInput}
                    aria-label={gt("Skill URL")}
                    disabled={busy}
                    placeholder="https://github.com/owner/repo/blob/main/skills/ux/SKILL.md"
                    className="h-8 flex-1 text-xs"
                    onChange={(event) => {
                      setUrlInput(event.target.value);
                      setUrlPreview(null);
                    }}
                  />
                  <Button size="xs" type="submit" disabled={busy || !urlInput.trim()}>
                    {gt("Preview")}
                  </Button>
                </form>
                {urlPreview && (
                  <div className="flex items-start justify-between gap-3 rounded-lg border bg-card p-2.5">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="text-xs font-medium">{urlPreview.data.suggestedName}</p>
                      <p className="line-clamp-2 text-2xs text-muted-foreground">
                        {urlPreview.data.suggestedPurpose}
                      </p>
                      <code className="block text-2xs text-muted-foreground">
                        skills/{urlPreview.data.skillFileName}
                      </code>
                    </div>
                    <Button
                      size="xs"
                      disabled={busy}
                      onClick={() => void installSkill({ sourceUrl: urlPreview.url })}
                    >
                      {gt("Install")}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        {error === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        {loadError === null ? null : (
          <div className="flex items-center justify-between gap-2">
            <p role="alert" className="text-xs text-destructive">
              {loadError}
            </p>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setLoadError(null);
                setLoadAttempt((attempt) => attempt + 1);
              }}
            >
              {gt("Retry")}
            </Button>
          </div>
        )}
        {skills === null && loadError === null ? (
          <p role="status" className="text-xs text-muted-foreground">
            {gt("Loading guides…")}
          </p>
        ) : null}
        {skills?.length === 0 && newGuide === null ? (
          <p className="rounded-xl border border-dashed border-border px-3 py-3 text-sm text-muted-foreground">
            {gt("No guides yet. Drop a .md/.txt file here or add a checklist for this knight.")}
          </p>
        ) : null}

        {newGuide === null ? null : (
          <form
            className="space-y-3 rounded-xl border border-border bg-muted/25 p-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!duplicate) void save(fileName, newGuide.content, true);
            }}
          >
            <label className="grid gap-1.5 text-sm font-medium" htmlFor="bot-setup-skill-name">
              {gt("Guide name")}
              <Input
                id="bot-setup-skill-name"
                value={newGuide.name}
                placeholder={gt("e.g. Weekly summary template")}
                autoComplete="off"
                disabled={busy}
                onChange={(event) => setNewGuide({ ...newGuide, name: event.target.value })}
              />
            </label>
            {duplicate ? (
              <p className="text-xs text-destructive">
                {gt("You already have a guide with this name.")}
              </p>
            ) : null}
            <label
              className="grid gap-1.5 text-sm font-medium"
              htmlFor="bot-setup-new-skill-content"
            >
              {gt("Steps or template")}
              <Textarea
                id="bot-setup-new-skill-content"
                className="min-h-32 text-xs"
                placeholder={gt("Write the steps, checklist, or format you want the knight to use…")}
                value={newGuide.content}
                disabled={busy}
                onChange={(event) => setNewGuide({ ...newGuide, content: event.target.value })}
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setNewGuide(null)}>
                {gt("Cancel")}
              </Button>
              <Button
                size="sm"
                type="submit"
                disabled={busy || duplicate || !isValidSkillFileName(fileName)}
              >
                {gt("Save guide")}
              </Button>
            </div>
          </form>
        )}

        {skills?.length ? (
          <ul className="space-y-2">
            {skills.map((skill) => {
              const expanded = selected === skill.name;
              const editorId = `bot-setup-skill-editor-${skill.name}`;
              const draft = drafts.get(skill.name) ?? skill.content;
              const preview = skill.content
                .trimStart()
                .replace(/^#+\s*/, "")
                .split(/\r\n?|\n/, 1)[0]
                ?.trimEnd();
              const title = friendlyGuideTitle(skill.name);
              return (
                <li key={skill.name} className="rounded-xl border border-border/70">
                  <Button
                    variant="ghost"
                    className="h-auto min-h-12 w-full justify-start gap-2.5 rounded-xl px-3 py-2 text-left"
                    aria-expanded={expanded}
                    aria-controls={expanded ? editorId : undefined}
                    onClick={() => setSelected(expanded ? null : skill.name)}
                  >
                    <FileTextIcon className="size-4 text-muted-foreground" />
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <span className="truncate text-sm font-medium">{title}</span>
                      <span className="truncate text-xs font-normal text-muted-foreground">
                        {preview || gt("Empty guide")}
                      </span>
                    </span>
                    <CaretDownIcon
                      className={cn("size-4 text-muted-foreground", expanded && "rotate-180")}
                    />
                  </Button>
                  {expanded ? (
                    <div id={editorId} className="space-y-3 border-t border-border/60 p-3">
                      <Textarea
                        aria-label={gt("Guide content for {name}", { name: title })}
                        className="min-h-36 text-xs"
                        value={draft}
                        disabled={busy}
                        onChange={(event) => {
                          const content = event.target.value;
                          setDrafts((current) => new Map(current).set(skill.name, content));
                        }}
                      />
                      <div className="flex items-center justify-between gap-2">
                        <Button
                          size="sm"
                          variant="ghost-destructive"
                          disabled={busy}
                          onClick={() => void remove(skill.name)}
                        >
                          <TrashIcon className="size-3.5" />
                          {gt("Delete")}
                        </Button>
                        <Button
                          size="sm"
                          disabled={busy || draft === skill.content}
                          onClick={() => void save(skill.name, draft)}
                        >
                          {gt("Save")}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </SettingsSection>
  );
}
