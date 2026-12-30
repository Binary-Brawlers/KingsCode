import type { Bot, BotKnowledgeEntry, BotKnowledgeKind } from "@kingscode/protocol";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ArrowSquareOutIcon,
  FileTextIcon,
  FolderOpenIcon,
  ImagesIcon,
  LinkSimpleIcon,
  PencilSimpleIcon,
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
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import {
  classifyUploadKind,
  fileToBase64,
  formatByteSize,
  groupKnowledgeEntries,
  IMAGE_TAGS,
  type ImageReferenceTag,
  isLikelyUrl,
  knowledgeTagLabel,
  validateKnowledgeFileSize,
} from "./botKnowledge.logic";
import {
  addBotKnowledgeFile,
  addBotKnowledgeFolder,
  addBotKnowledgeLink,
  deleteBotKnowledge,
  listBotKnowledge,
  readBotKnowledgePreview,
  updateBotKnowledge,
} from "./useBots";

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

type AddMode = "none" | "link" | "folder";

/** Multi-modal knowledge pack manager: files, tagged visual references, links, and live folders. */
export function BotKnowledgeSection({
  bot,
  bots,
}: {
  readonly bot: Bot;
  readonly bots: ReadonlyArray<Bot>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [entries, setEntries] = useState<ReadonlyArray<BotKnowledgeEntry> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [addMode, setAddMode] = useState<AddMode>("none");
  const [defaultImageTag, setDefaultImageTag] = useState<ImageReferenceTag>("reference");

  const [linkUrl, setLinkUrl] = useState("");
  const [linkTitle, setLinkTitle] = useState("");
  const [linkNote, setLinkNote] = useState("");
  const [linkSnapshot, setLinkSnapshot] = useState(true);

  const [folderPath, setFolderPath] = useState("");
  const [folderTitle, setFolderTitle] = useState("");
  const [folderNote, setFolderNote] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editTag, setEditTag] = useState("");

  const [previews, setPreviews] = useState<
    ReadonlyMap<string, { dataUrl?: string; text?: string }>
  >(() => new Map());
  const [expandedTextId, setExpandedTextId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- refreshes knowledge manifest on bot updates and local mutations
  useEffect(() => {
    if (busy) return;
    let active = true;
    listBotKnowledge(bot.id)
      .then((result) => {
        if (!active) return;
        setEntries(result);
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (active) setLoadError(errorText(cause));
      });
    return () => {
      active = false;
    };
  }, [bot.id, bots, busy, loadAttempt]);

  // Lazily fetch inline previews for image cards. Each one is a full image, so a read that is
  // under way is left to finish rather than started again when another arrives.
  const previewReadsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- loads image thumbnails from daemon for entries not read yet
  useEffect(() => {
    for (const entry of entries ?? []) {
      if (entry.kind !== "image" || previewReadsRef.current.has(entry.id)) continue;
      previewReadsRef.current.add(entry.id);
      const keep = (preview: { dataUrl?: string; text?: string }) => {
        if (mountedRef.current) {
          setPreviews((current) => new Map(current).set(entry.id, preview));
        }
      };
      readBotKnowledgePreview(bot.id, entry.id)
        .then((result) =>
          keep(
            result.dataBase64 && result.mimeType
              ? { dataUrl: `data:${result.mimeType};base64,${result.dataBase64}` }
              : result.textPreview
                ? { text: result.textPreview }
                : {},
          ),
        )
        .catch(() => keep({}));
    }
  }, [bot.id, entries]);

  const uploadFiles = async (fileList: FileList | null, forceKind?: "image" | "file") => {
    if (!fileList || fileList.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    let addedCount = 0;
    const failed: string[] = [];
    for (const file of Array.from(fileList)) {
      const sizeError = validateKnowledgeFileSize(file.size);
      if (sizeError !== null) {
        failed.push(`${file.name}: ${sizeError}`);
        continue;
      }
      try {
        const kind: BotKnowledgeKind = forceKind ?? classifyUploadKind(file);
        const contentBase64 = await fileToBase64(file);
        const entry = await addBotKnowledgeFile({
          id: bot.id,
          fileName: file.name,
          contentBase64,
          kind,
          ...(file.type ? { mimeType: file.type } : {}),
          title: file.name,
          ...(kind === "image" ? { tag: defaultImageTag } : {}),
        });
        setEntries((current) => [...(current ?? []), entry]);
        addedCount += 1;
      } catch (cause) {
        failed.push(`${file.name}: ${errorText(cause)}`);
      }
    }
    if (addedCount > 0) {
      setFeedback(
        addedCount === 1
          ? gt("Added 1 item")
          : gt("Added {count} items", { count: addedCount }),
      );
    }
    if (failed.length > 0) setError(failed.join(" · "));
    setBusy(false);
  };

  const submitLink = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedUrl = linkUrl.trim();
    if (!isLikelyUrl(trimmedUrl)) {
      setError(gt("Enter a valid http:// or https:// URL."));
      return;
    }
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const entry = await addBotKnowledgeLink({
        id: bot.id,
        url: trimmedUrl,
        ...(linkTitle.trim() ? { title: linkTitle.trim() } : {}),
        ...(linkNote.trim() ? { note: linkNote.trim() } : {}),
        snapshot: linkSnapshot,
      });
      setEntries((current) => [...(current ?? []), entry]);
      setLinkUrl("");
      setLinkTitle("");
      setLinkNote("");
      setAddMode("none");
      setFeedback(entry.snapshotPath ? gt("Link saved with snapshot") : gt("Link saved"));
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const submitFolder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedPath = folderPath.trim();
    if (!trimmedPath) {
      setError(gt("Enter a local folder path to mount."));
      return;
    }
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const entry = await addBotKnowledgeFolder({
        id: bot.id,
        path: trimmedPath,
        ...(folderTitle.trim() ? { title: folderTitle.trim() } : {}),
        ...(folderNote.trim() ? { note: folderNote.trim() } : {}),
      });
      setEntries((current) => [...(current ?? []), entry]);
      setFolderPath("");
      setFolderTitle("");
      setFolderNote("");
      setAddMode("none");
      setFeedback(gt("Live folder linked"));
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const startEdit = (entry: BotKnowledgeEntry) => {
    setEditingId(entry.id);
    setEditTitle(entry.title);
    setEditNote(entry.note ?? "");
    setEditTag(entry.tag ?? "");
  };

  const saveEdit = async (entryId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const updated = await updateBotKnowledge({
        id: bot.id,
        entryId,
        title: editTitle.trim(),
        note: editNote.trim(),
        tag: editTag.trim(),
      });
      setEntries((current) =>
        (current ?? []).map((item) => (item.id === entryId ? updated : item)),
      );
      setEditingId(null);
      setFeedback(gt("Updated"));
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const remove = async (entry: BotKnowledgeEntry) => {
    const prompt =
      entry.kind === "folder"
        ? gt('Unlink folder "{name}"? Your files on disk will not be deleted.', {
            name: entry.title,
          })
        : gt('Remove "{name}" from this knight?', { name: entry.title });
    if (busy || !window.confirm(prompt)) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await deleteBotKnowledge(bot.id, entry.id);
      setEntries((current) => (current ?? []).filter((item) => item.id !== entry.id));
      setFeedback(entry.kind === "folder" ? gt("Folder unlinked") : gt("Removed"));
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const toggleTextPreview = async (entryId: string) => {
    if (expandedTextId === entryId) {
      setExpandedTextId(null);
      return;
    }
    setExpandedTextId(entryId);
    if (previews.has(entryId)) return;
    try {
      const result = await readBotKnowledgePreview(bot.id, entryId);
      setPreviews((current) => {
        const next = new Map(current);
        next.set(entryId, result.textPreview ? { text: result.textPreview } : {});
        return next;
      });
    } catch {
      setPreviews((current) => {
        const next = new Map(current);
        next.set(entryId, {});
        return next;
      });
    }
  };

  const grouped = groupKnowledgeEntries(entries ?? []);

  return (
    <SettingsSection
      id="bot-setup-knowledge"
      title={gt("Knowledge & references")}
      headerAction={
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              void uploadFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(event) => {
              void uploadFiles(event.target.files, "image");
              event.target.value = "";
            }}
          />
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            <UploadSimpleIcon className="size-3.5" />
            {gt("Files")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => imageInputRef.current?.click()}
          >
            <ImagesIcon className="size-3.5" />
            {gt("Images")}
          </Button>
          <Button
            size="sm"
            variant={addMode === "link" ? "secondary" : "ghost"}
            disabled={busy}
            onClick={() => setAddMode(addMode === "link" ? "none" : "link")}
          >
            <LinkSimpleIcon className="size-3.5" />
            {gt("Link")}
          </Button>
          <Button
            size="sm"
            variant={addMode === "folder" ? "secondary" : "outline"}
            disabled={busy}
            onClick={() => setAddMode(addMode === "folder" ? "none" : "folder")}
          >
            <FolderOpenIcon className="size-3.5" />
            {gt("Folder")}
          </Button>
        </div>
      }
    >
      <div
        className={cn(
          "space-y-4 rounded-xl px-3 py-4 transition-colors sm:px-4",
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
          void uploadFiles(event.dataTransfer.files);
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {gt(
              "Drop PDFs, docs, data files, or reference images here. Everything is indexed into this knight's context automatically.",
            )}
          </p>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-2xs text-muted-foreground">
              {gt("New image tag")}
              <select
                value={defaultImageTag}
                onChange={(event) => {
                  const found = IMAGE_TAGS.find((t) => t === event.target.value);
                  if (found) setDefaultImageTag(found);
                }}
                className="rounded-md border bg-background px-1.5 py-0.5 text-2xs text-foreground"
              >
                {IMAGE_TAGS.map((tag) => (
                  <option key={tag} value={tag}>
                    {knowledgeTagLabel(tag, messages)}
                  </option>
                ))}
              </select>
            </label>
            {busy ? (
              <span role="status" className="text-xs text-muted-foreground">
                {gt("Saving…")}
              </span>
            ) : feedback ? (
              <span
                role="status"
                className="inline-flex items-center gap-1 text-xs text-muted-foreground"
              >
                <CheckIcon className="size-3.5 text-success" />
                {feedback}
              </span>
            ) : null}
          </div>
        </div>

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

        {addMode === "link" && (
          <form
            className="space-y-2.5 rounded-xl border border-border bg-muted/25 p-3"
            onSubmit={(event) => void submitLink(event)}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium">{gt("Add reference link")}</span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Close link form")}
                onClick={() => setAddMode("none")}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <Input
              value={linkUrl}
              aria-label={gt("Link URL")}
              placeholder="https://docs.example.com/design-system"
              disabled={busy}
              autoFocus
              onChange={(event) => setLinkUrl(event.target.value)}
            />
            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                value={linkTitle}
                aria-label={gt("Title (optional)")}
                placeholder={gt("Title (optional)")}
                disabled={busy}
                onChange={(event) => setLinkTitle(event.target.value)}
              />
              <Input
                value={linkNote}
                aria-label={gt("Why it matters (optional)")}
                placeholder={gt("Why it matters (optional)")}
                disabled={busy}
                onChange={(event) => setLinkNote(event.target.value)}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={linkSnapshot}
                  disabled={busy}
                  onCheckedChange={setLinkSnapshot}
                />
                {gt("Cache markdown snapshot for offline / fast reads")}
              </label>
              <Button size="sm" type="submit" disabled={busy || !linkUrl.trim()}>
                {gt("Save link")}
              </Button>
            </div>
          </form>
        )}

        {addMode === "folder" && (
          <form
            className="space-y-2.5 rounded-xl border border-border bg-muted/25 p-3"
            onSubmit={(event) => void submitFolder(event)}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium">{gt("Mount live workspace folder")}</span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Close folder form")}
                onClick={() => setAddMode("none")}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <p className="text-2xs text-muted-foreground">
              {gt(
                "Read-only live folder reference. Unlinking never modifies or deletes your files on disk.",
              )}
            </p>
            <Input
              value={folderPath}
              aria-label={gt("Folder path")}
              placeholder={gt("e.g. C:\\projects\\design-system or /docs/interviews")}
              disabled={busy}
              autoFocus
              onChange={(event) => setFolderPath(event.target.value)}
            />
            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                value={folderTitle}
                aria-label={gt("Label (optional)")}
                placeholder={gt("Label (optional)")}
                disabled={busy}
                onChange={(event) => setFolderTitle(event.target.value)}
              />
              <Input
                value={folderNote}
                aria-label={gt("What to look for here (optional)")}
                placeholder={gt("What to look for here (optional)")}
                disabled={busy}
                onChange={(event) => setFolderNote(event.target.value)}
              />
            </div>
            <div className="flex justify-end">
              <Button size="sm" type="submit" disabled={busy || !folderPath.trim()}>
                {gt("Link folder")}
              </Button>
            </div>
          </form>
        )}

        {entries === null && loadError === null ? (
          <p role="status" className="text-xs text-muted-foreground">
            {gt("Loading knowledge pack…")}
          </p>
        ) : entries?.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
            {gt(
              "No knowledge attached yet. Drop files or images here, or add a reference link or live folder.",
            )}
          </p>
        ) : null}

        {grouped.images.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              {gt("Visual references ({count})", { count: grouped.images.length })}
            </h3>
            <ul className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {grouped.images.map((entry) => {
                const preview = previews.get(entry.id);
                const tag = knowledgeTagLabel(entry.tag, messages);
                const isEditing = editingId === entry.id;
                return (
                  <li
                    key={entry.id}
                    className="overflow-hidden rounded-xl border border-border/70 bg-card"
                  >
                    <div className="flex aspect-video items-center justify-center bg-muted/40">
                      {preview?.dataUrl ? (
                        <img
                          src={preview.dataUrl}
                          alt={entry.title}
                          className="size-full object-cover"
                        />
                      ) : (
                        <ImagesIcon className="size-5 text-muted-foreground/60" />
                      )}
                    </div>
                    <div className="space-y-1.5 p-2.5">
                      {isEditing ? (
                        <div className="space-y-1.5">
                          <Input
                            value={editTitle}
                            aria-label={gt("Title for {name}", { name: entry.title })}
                            disabled={busy}
                            onChange={(e) => setEditTitle(e.target.value)}
                            className="h-7 text-xs"
                          />
                          <select
                            value={editTag}
                            aria-label={gt("Tag for {name}", { name: entry.title })}
                            disabled={busy}
                            onChange={(e) => setEditTag(e.target.value)}
                            className="w-full rounded-md border bg-background px-1.5 py-1 text-2xs"
                          >
                            <option value="">{gt("No tag")}</option>
                            {IMAGE_TAGS.map((t) => (
                              <option key={t} value={t}>
                                {knowledgeTagLabel(t, messages)}
                              </option>
                            ))}
                          </select>
                          <Textarea
                            value={editNote}
                            aria-label={gt("Note for {name}", { name: entry.title })}
                            disabled={busy}
                            rows={2}
                            placeholder={gt("Caption / how to use this image")}
                            onChange={(e) => setEditNote(e.target.value)}
                            className="text-2xs"
                          />
                          <div className="flex justify-end gap-1">
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => setEditingId(null)}
                            >
                              {gt("Cancel")}
                            </Button>
                            <Button
                              size="xs"
                              disabled={busy}
                              onClick={() => void saveEdit(entry.id)}
                            >
                              {gt("Save")}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-start justify-between gap-2">
                            <p className="min-w-0 truncate text-xs font-medium">{entry.title}</p>
                            <div className="flex shrink-0 items-center gap-0.5">
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label={gt("Edit {name}", { name: entry.title })}
                                disabled={busy}
                                onClick={() => startEdit(entry)}
                              >
                                <PencilSimpleIcon className="size-3" />
                              </Button>
                              <Button
                                size="icon-xs"
                                variant="ghost-destructive"
                                aria-label={gt("Remove {name}", { name: entry.title })}
                                onClick={() => void remove(entry)}
                              >
                                <TrashIcon className="size-3" />
                              </Button>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            {tag && (
                              <Badge size="sm" variant="secondary">
                                {tag}
                              </Badge>
                            )}
                            {formatByteSize(entry.sizeBytes) && (
                              <span className="text-2xs text-muted-foreground">
                                {formatByteSize(entry.sizeBytes)}
                              </span>
                            )}
                          </div>
                          {entry.note && (
                            <p className="line-clamp-2 text-2xs text-muted-foreground">
                              {entry.note}
                            </p>
                          )}
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {grouped.files.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              {gt("Files & documents ({count})", { count: grouped.files.length })}
            </h3>
            <ul className="space-y-1.5">
              {grouped.files.map((entry) => {
                const isEditing = editingId === entry.id;
                const expanded = expandedTextId === entry.id;
                const preview = previews.get(entry.id);
                const size = formatByteSize(entry.sizeBytes);
                const tag = knowledgeTagLabel(entry.tag, messages);
                return (
                  <li key={entry.id} className="rounded-xl border border-border/70 p-2.5">
                    {isEditing ? (
                      <div className="space-y-2">
                        <Input
                          value={editTitle}
                          aria-label={gt("Title for {name}", { name: entry.title })}
                          disabled={busy}
                          onChange={(e) => setEditTitle(e.target.value)}
                          className="h-8 text-xs"
                        />
                        <Input
                          value={editNote}
                          aria-label={gt("Note for {name}", { name: entry.title })}
                          disabled={busy}
                          placeholder={gt("Note / instructions for reading this file")}
                          onChange={(e) => setEditNote(e.target.value)}
                          className="h-8 text-xs"
                        />
                        <div className="flex justify-end gap-1.5">
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => setEditingId(null)}
                          >
                            {gt("Cancel")}
                          </Button>
                          <Button size="xs" disabled={busy} onClick={() => void saveEdit(entry.id)}>
                            {gt("Save")}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-2.5">
                          <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                          <button
                            type="button"
                            className="min-w-0 flex-1 text-left"
                            onClick={() => void toggleTextPreview(entry.id)}
                          >
                            <span className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-xs font-medium">{entry.title}</span>
                              {tag && (
                                <Badge size="sm" variant="secondary">
                                  {tag}
                                </Badge>
                              )}
                              {size && (
                                <span className="text-2xs text-muted-foreground">{size}</span>
                              )}
                            </span>
                            {entry.note && (
                              <span className="block truncate text-2xs text-muted-foreground">
                                {entry.note}
                              </span>
                            )}
                          </button>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt("Edit {name}", { name: entry.title })}
                                disabled={busy}
                            onClick={() => startEdit(entry)}
                          >
                            <PencilSimpleIcon className="size-3" />
                          </Button>
                          <Button
                            size="icon-xs"
                            variant="ghost-destructive"
                            aria-label={gt("Remove {name}", { name: entry.title })}
                            onClick={() => void remove(entry)}
                          >
                            <TrashIcon className="size-3" />
                          </Button>
                        </div>
                        {expanded && (
                          <pre className="max-h-48 overflow-auto rounded-lg bg-muted/40 p-2 font-mono text-2xs whitespace-pre-wrap text-muted-foreground">
                            {preview?.text ?? gt("No inline text preview available for this file type.")}
                          </pre>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {grouped.links.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              {gt("Reference links ({count})", { count: grouped.links.length })}
            </h3>
            <ul className="space-y-1.5">
              {grouped.links.map((entry) => {
                const expanded = expandedTextId === entry.id;
                const preview = previews.get(entry.id);
                return (
                  <li key={entry.id} className="rounded-xl border border-border/70 p-2.5">
                    <div className="flex items-start gap-2.5">
                      <LinkSimpleIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <a
                            href={entry.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 truncate text-xs font-medium hover:underline"
                          >
                            {entry.title}
                            <ArrowSquareOutIcon className="size-3 shrink-0 text-muted-foreground" />
                          </a>
                          {entry.snapshotPath && (
                            <button
                              type="button"
                              onClick={() => void toggleTextPreview(entry.id)}
                              className="rounded-full"
                            >
                              <Badge size="sm" variant="secondary">
                                {gt("Snapshot cached")}
                              </Badge>
                            </button>
                          )}
                        </div>
                        {entry.url && (
                          <p className="truncate font-mono text-2xs text-muted-foreground">
                            {entry.url}
                          </p>
                        )}
                        {entry.note && (
                          <p className="text-2xs text-muted-foreground">{entry.note}</p>
                        )}
                      </div>
                      <Button
                        size="icon-xs"
                        variant="ghost-destructive"
                        aria-label={gt("Remove {name}", { name: entry.title })}
                        onClick={() => void remove(entry)}
                      >
                        <TrashIcon className="size-3" />
                      </Button>
                    </div>
                    {expanded && preview?.text && (
                      <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-muted/40 p-2 font-mono text-2xs whitespace-pre-wrap text-muted-foreground">
                        {preview.text}
                      </pre>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {grouped.folders.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              {gt("Live workspace folders ({count})", { count: grouped.folders.length })}
            </h3>
            <ul className="space-y-1.5">
              {grouped.folders.map((entry) => {
                const expanded = expandedTextId === entry.id;
                const preview = previews.get(entry.id);
                return (
                  <li key={entry.id} className="rounded-xl border border-border/70 p-2.5">
                    <div className="flex items-start gap-2.5">
                      <FolderOpenIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        onClick={() => void toggleTextPreview(entry.id)}
                      >
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-medium">{entry.title}</span>
                          <Badge size="sm" variant="secondary">
                            {gt("Live")}
                          </Badge>
                        </span>
                        {entry.path && (
                          <code className="block truncate font-mono text-2xs text-muted-foreground">
                            {entry.path}
                          </code>
                        )}
                        {entry.note && (
                          <span className="block text-2xs text-muted-foreground">{entry.note}</span>
                        )}
                      </button>
                      <Button
                        size="xs"
                        variant="ghost-destructive"
                        onClick={() => void remove(entry)}
                      >
                        {gt("Unlink")}
                      </Button>
                    </div>
                    {expanded && preview?.text && (
                      <pre className="mt-2 max-h-40 overflow-auto rounded-lg bg-muted/40 p-2 font-mono text-2xs whitespace-pre-wrap text-muted-foreground">
                        {preview.text}
                      </pre>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </SettingsSection>
  );
}
