import type {
  BotAssignment,
  BotAssignmentArtifact,
  BotAssignmentReadArtifactResult,
  BotAssignmentStep,
} from "@kingscode/protocol";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  CaretDownIcon,
  CaretRightIcon,
  ClipboardTextIcon,
  FileCodeIcon,
  FileTextIcon,
  GitPullRequestIcon,
  ImageIcon,
  LinkIcon,
  ArrowCounterClockwiseIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { cn } from "../../lib/utils";
import { formatRelativeTime } from "../../timestampFormat";
import { BotKnight } from "../knights/BotKnight";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { useBotDirectory } from "./BotDirectory";
import {
  formatStepDuration,
  isAssignmentActive,
  leadWaitsForTeam,
  isSafeHttpUrl,
  shortHash,
  splitAssignments,
  stepDependencies,
  stepHandoffSource,
} from "./knightAssignments.logic";
import { problemText } from "./knightDesk.logic";
import { prepareKnightWindow } from "./openKnightWindow";
import {
  cancelBotAssignment,
  readBotAssignmentArtifact,
  retryBotAssignmentStep,
  steerBotAssignment,
} from "./useBots";

export function KnightAssignmentsPanel() {
  const gt = useGT();
  const { botAssignments } = useBotDirectory();
  const { active, recent } = useMemo(() => splitAssignments(botAssignments), [botAssignments]);
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(8);
  if (!botAssignments.length) return null;
  return (
    <section className="space-y-3" aria-label={gt("Assignments")}>
      {active.map((a) => (
        <KnightAssignmentCard key={a.id} assignment={a} />
      ))}
      {recent.length > 0 && (
        <details onToggle={(e) => setOpen(e.currentTarget.open)} className="space-y-2">
          <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground">
            {gt("Recent assignments")} · {recent.length}
          </summary>
          {open &&
            recent.slice(0, limit).map((a) => <KnightAssignmentCard key={a.id} assignment={a} />)}
          {open && recent.length > limit && (
            <Button
              type="button"
              size="compact"
              variant="ghost"
              onClick={() => setLimit(limit + 8)}
            >
              {gt("Show more")}
            </Button>
          )}
        </details>
      )}
    </section>
  );
}

function Report({ text, error, expanded }: { text: string; error: boolean; expanded: boolean }) {
  const gt = useGT();
  const [more, setMore] = useState(false);
  const long = text.length > 100 || text.split("\n").length > 2;
  return (
    <div
      className={cn(
        "text-xs leading-relaxed wrap-anywhere",
        error ? "text-destructive" : "text-muted-foreground",
      )}
    >
      <p className={cn("whitespace-pre-wrap", long && !more && !expanded && "line-clamp-2")}>
        {text}
      </p>
      {long && !expanded && (
        <Button
          type="button"
          variant="link"
          size="micro"
          aria-expanded={more}
          onClick={() => setMore(!more)}
        >
          {more ? gt("Show less") : gt("Show more")}
        </Button>
      )}
    </div>
  );
}

function stepLabel(step: BotAssignmentStep, gt: ReturnType<typeof useGT>) {
  if (step.status === "queued" || step.deliveryState === "queued_busy")
    return gt("Queued — waiting for slot");
  return {
    pending: gt("Waiting in order"),
    running: gt("Working"),
    needs_you: gt("Needs you"),
    done: gt("Done"),
    failed: gt("Failed"),
    cancelled: gt("Cancelled"),
  }[step.status];
}

export function KnightAssignmentCard({
  assignment: a,
  follow,
  defaultOpen = true,
}: {
  assignment: BotAssignment;
  follow?: (handles: string) => void;
  defaultOpen?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { bots, offline, showCompanion, nowMs } = useBotDirectory();
  const [open, setOpen] = useState(defaultOpen);
  const [expanded, setExpanded] = useState(false);
  const [steering, setSteering] = useState(false);
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const active = isAssignmentActive(a);
  const compact = !!follow && !expanded;
  const canSteer = !offline && (active || a.status === "done");
  const pairs = a.steps.flatMap((s) => (s.runId ? [[s.botId, s.runId] as [string, string]] : []));
  const members = new Map(a.steps.map((s) => [s.botId, s]));
  const defaultTarget =
    a.steps.find((s) => s.status === "running" || s.status === "needs_you")?.botId ??
    a.steps.find((s) => s.status === "queued")?.botId ??
    a.leadBotId ??
    a.steps[0]?.botId;
  const waitingLead = leadWaitsForTeam(a)
    ? a.steps.findLast((s) => s.botId === a.leadBotId)
    : undefined;
  const status = {
    queued: gt("Queued"),
    running: gt("Running"),
    needs_you: gt("Needs you"),
    done: gt("Done"),
    failed: gt("Failed"),
    cancelled: gt("Cancelled"),
  }[a.status];
  const mode = {
    ordered: gt("Ordered relay"),
    parallel: gt("At the same time"),
    lead: gt("Lead coordinates"),
  }[a.mode];

  async function submit(action: "cancel" | "steer" | { stepId: string }) {
    if (busy || offline) return;
    setBusy(true);
    setError(undefined);
    try {
      if (typeof action === "object") {
        await retryBotAssignmentStep({ id: a.id, stepId: action.stepId });
        return;
      }
      if (action === "cancel") await cancelBotAssignment({ id: a.id });
      else {
        const botId = target ?? defaultTarget;
        await steerBotAssignment({
          id: a.id,
          message: message.trim(),
          ...(botId ? { botId } : {}),
        });
      }
      setSteering(false);
      setMessage("");
      setTarget(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  if (follow && !open) {
    return (
      <button
        type="button"
        aria-expanded={false}
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-2 rounded-xl border bg-card/70 px-3 py-2 text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
      >
        <CaretRightIcon className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left font-medium">{a.title}</span>
        <span className="shrink-0 text-muted-foreground">{status}</span>
      </button>
    );
  }

  return (
    <article
      className={cn(
        "min-w-0 space-y-3 rounded-2xl border bg-card/70 p-4 text-xs",
        compact && "space-y-1.5 rounded-xl p-2.5",
      )}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-48 space-y-1">
          <h3 className={cn("text-sm font-medium wrap-anywhere", compact && "truncate")}>
            {follow ? (
              <button
                type="button"
                aria-expanded={true}
                onClick={() => setOpen(false)}
                className="flex w-full items-center gap-1 rounded text-left focus-visible:ring-2 focus-visible:ring-ring"
              >
                <CaretDownIcon className="size-4 shrink-0" />
                <span className={cn("min-w-0", compact && "truncate")}>{a.title}</span>
              </button>
            ) : (
              a.title
            )}
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
            <span
              className={cn(
                "rounded-full bg-muted px-2 py-0.5 font-medium",
                active && "bg-primary/10 text-primary",
                a.status === "failed" && "text-destructive",
                a.status === "needs_you" && "bg-primary text-primary-foreground",
              )}
            >
              {status}
            </span>
            <span className="rounded-full border px-2 py-0.5">{mode}</span>
            {a.leadBotName && <span>{gt("Lead {name}", { name: a.leadBotName })}</span>}
            <time dateTime={a.updatedAt}>
              {formatRelativeTime(a.updatedAt, nowMs, messages)?.label}
            </time>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {follow && (
            <Button
              type="button"
              size="compact"
              variant="ghost"
              onClick={() => void navigate({ to: "/bots" })}
            >
              {gt("Open in Hall")}
            </Button>
          )}
          {showCompanion && pairs.length > 0 && (
            <Button
              type="button"
              size="compact"
              variant="ghost"
              onClick={() => void prepareKnightWindow(showCompanion)(pairs)}
            >
              {gt("Open window")}
            </Button>
          )}
          {canSteer && (
            <Button
              type="button"
              size="compact"
              variant="outline"
              aria-expanded={steering}
              onClick={() => setSteering(!steering)}
            >
              {gt("Steer")}
            </Button>
          )}
          {active && !offline && (
            <Button
              type="button"
              size="compact"
              variant="ghost-destructive"
              disabled={busy}
              onClick={() => void submit("cancel")}
            >
              {gt("Stop")}
            </Button>
          )}
          {follow && (
            <>
              <Button
                type="button"
                size="compact"
                variant="ghost"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? gt("Compact") : gt("Expand")}
              </Button>
              <Button
                type="button"
                size="compact"
                variant="ghost"
                onClick={() =>
                  follow(Array.from(members.values(), (s) => "@" + s.botSlug).join(" ") + " ")
                }
              >
                {gt("Follow up")}
              </Button>
            </>
          )}
        </div>
      </header>
      {canSteer && steering && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/60 p-2">
          {members.size > 1 && (
            <select
              aria-label={gt("Knight")}
              className="max-w-full rounded border bg-background p-1"
              disabled={busy}
              value={target ?? defaultTarget ?? ""}
              onChange={(e) => setTarget(e.target.value)}
            >
              {Array.from(members.values(), (s) => (
                <option key={s.botId} value={s.botId}>
                  {s.botName}
                </option>
              ))}
            </select>
          )}
          <Textarea
            rows={1}
            className="min-w-0 flex-1 basis-48"
            aria-label={gt("Steering instructions")}
            placeholder={gt("What should change?")}
            value={message}
            disabled={busy}
            onChange={(e) => setMessage(e.target.value)}
          />
          <Button
            type="button"
            size="compact"
            disabled={busy || !message.trim()}
            onClick={() => void submit("steer")}
          >
            {gt("Send")}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="rounded-md bg-destructive/10 p-2 text-destructive">
          {error}
        </p>
      )}
      {a.acceptanceCriteria && (
        <p className={cn("wrap-anywhere text-muted-foreground", compact && "line-clamp-2")}>
          <strong className="text-foreground">{gt("Done means")}</strong> {a.acceptanceCriteria}
        </p>
      )}
      <ol className="divide-y border-y">
        {a.steps.map((s) => {
          const bot = bots.find((b) => b.id === s.botId);
          const waiting =
            s.status === "pending"
              ? [
                  ...new Set(
                    stepDependencies(a, s)
                      .filter((d) => d.status !== "done")
                      .map((d) => d.botName),
                  ),
                ]
              : [];
          const from = waiting.length ? null : stepHandoffSource(a, s);
          const report = s.error ? problemText(s.error, messages) : s.reportSummary;
          const duration = formatStepDuration(s.startedAt, s.finishedAt, nowMs);
          const threadId = s.threadId;
          return (
            <li key={s.id} className={cn("flex items-start gap-2 py-2", compact && "py-1")}>
              {bot && <BotKnight bot={bot} className={compact ? "size-6" : "size-8"} />}
              <div className="min-w-0 flex-1">
                <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium">
                    {from && <span className="text-muted-foreground">{from} → </span>}
                    {s.botName}
                  </span>
                  {s.useWorktree && (
                    <span className="rounded bg-muted px-1.5 py-0.5">{gt("Separate copy")}</span>
                  )}
                  {s.roleLabel && (
                    <span className="rounded bg-muted px-1.5 py-0.5">{s.roleLabel}</span>
                  )}
                  <span
                    className={cn(
                      "ml-auto text-muted-foreground",
                      s.status === "failed" && "text-destructive",
                      s.status === "needs_you" && "font-semibold text-primary",
                    )}
                  >
                    {s === waitingLead && s.status === "done"
                      ? gt("Waiting for the team")
                      : waiting.length
                        ? gt("Waiting for {names}", { names: waiting.join(", ") })
                        : stepLabel(s, gt)}
                  </span>
                  {duration && (
                    <span className="tabular-nums text-muted-foreground/80">{duration}</span>
                  )}
                  {s.status === "failed" && !offline && a.status !== "cancelled" && (
                    <Button
                      type="button"
                      size="micro"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void submit({ stepId: s.id })}
                    >
                      <ArrowCounterClockwiseIcon /> {gt("Retry")}
                    </Button>
                  )}
                  {threadId && (
                    <Button
                      type="button"
                      variant="link"
                      size="micro"
                      onClick={() =>
                        void navigate({
                          to: "/bots",
                          search: { bot: s.botId, tab: "chat", chat: threadId },
                        })
                      }
                    >
                      {gt("Open chat")}
                    </Button>
                  )}
                </div>
                {report && <Report text={report} error={!!s.error} expanded={expanded} />}
              </div>
            </li>
          );
        })}
      </ol>
      {!compact && (
        <p className="whitespace-pre-wrap wrap-anywhere">
          {a.finalSummary ? problemText(a.finalSummary, messages) : a.brief}
        </p>
      )}
      {a.artifacts.length > 0 && <Artifacts assignment={a} />}
    </article>
  );
}

const icons = {
  file: FileTextIcon,
  image: ImageIcon,
  diff: FileCodeIcon,
  pr: GitPullRequestIcon,
  link: LinkIcon,
  report: ClipboardTextIcon,
};

function Artifacts({ assignment }: { assignment: BotAssignment }) {
  const gt = useGT();
  const [preview, setPreview] = useState<{
    file: BotAssignmentArtifact;
    result?: BotAssignmentReadArtifactResult;
    error?: string;
  }>();
  async function open(file: BotAssignmentArtifact) {
    if (file.kind === "pr" || file.kind === "link") {
      if (file.url && isSafeHttpUrl(file.url))
        window.open(file.url, "_blank", "noopener,noreferrer");
      else setPreview({ file, error: gt("Invalid link") });
      return;
    }
    const pending = { file };
    setPreview(pending);
    try {
      const result = await readBotAssignmentArtifact(assignment.id, file.id);
      setPreview((current) => (current === pending ? { file, result } : current));
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      setPreview((current) => (current === pending ? { file, error } : current));
    }
  }
  const result = preview?.result;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 font-medium text-muted-foreground">{gt("Evidence & artifacts")}</span>
        {assignment.artifacts.map((file) => {
          const Icon = icons[file.kind];
          const hash = shortHash(file.sha256);
          return (
            <Button
              type="button"
              key={file.id}
              size="compact"
              variant="outline"
              className="max-w-full"
              onClick={() => void open(file)}
            >
              <Icon />
              <span className="rounded bg-muted px-1 font-mono">v{file.version}</span>
              <span className="truncate">{file.title}</span>
              {file.producedByBotName && (
                <span className="truncate text-muted-foreground">{file.producedByBotName}</span>
              )}
              {hash !== null && <code className="text-muted-foreground">{hash}</code>}
            </Button>
          );
        })}
      </div>
      {preview && (
        <div className="space-y-1.5 rounded-lg border bg-background p-3 wrap-anywhere">
          <div className="flex items-center justify-between gap-2">
            <strong>{preview.file.title}</strong>
            {result?.truncated && (
              <span className="rounded bg-muted px-2 py-1">{gt("Preview truncated")}</span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt("Close preview")}
              onClick={() => setPreview(undefined)}
            >
              <XIcon />
            </Button>
          </div>
          {preview.file.path && <p className="font-mono">{preview.file.path}</p>}
          {preview.file.note && preview.file.note !== result?.textPreview && (
            <p>{preview.file.note}</p>
          )}
          {preview.file.sha256 && (
            <p className="font-mono text-muted-foreground">SHA-256 {preview.file.sha256}</p>
          )}
          {preview.error ? (
            <p role="alert" className="bg-destructive/10 p-2 text-destructive">
              {preview.error}
            </p>
          ) : !result ? (
            <p role="status">{gt("Loading preview…")}</p>
          ) : result.dataBase64 &&
            result.mimeType &&
            /^image\/(png|jpeg|webp|gif)$/.test(result.mimeType) ? (
            <img
              className="max-h-80 max-w-full object-contain"
              alt={preview.file.title}
              src={`data:${result.mimeType};base64,${result.dataBase64}`}
            />
          ) : result.textPreview !== undefined ? (
            <pre className="max-h-64 overflow-auto rounded bg-muted/50 p-2">
              {result.textPreview}
            </pre>
          ) : (
            <p>{gt("Preview unavailable")}</p>
          )}
        </div>
      )}
    </div>
  );
}
