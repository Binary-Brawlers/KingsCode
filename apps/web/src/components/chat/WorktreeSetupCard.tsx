import { T, Var, msg, useGT, useMessages } from "gt-react";
import { type MessageResolver } from "~/i18n/messages";
import { type WorktreeSetupSnapshot, type WorktreeSetupStage } from "@kingscode/contracts";
import { worktreeSetupStageLabel } from "@kingscode/client-runtime/contract-labels";
import {
  canCancelWorktreeSetup,
  worktreeSetupProgress,
} from "@kingscode/client-runtime/worktree-setup";
import { formatDuration } from "@kingscode/shared/orchestrationTimingCopy";
import {
  WarningCircleIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  XCircleIcon,
  LaptopIcon,
  MinusIcon,
  TerminalIcon,
  XIcon,
  CaretDownIcon,
  CaretRightIcon,
} from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { MiddleTruncate } from "../ui/middle-truncate";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import { useNowSecond } from "~/hooks/useNowSecond";
import { WorkLogRow } from "./WorkLog";

interface WorktreeSetupCardProps {
  snapshot: WorktreeSetupSnapshot;
  onCancel: (() => void) | null;
  onWorkLocally: (() => void) | null;
  onOpenTerminal: (() => void) | null;
}

function elapsedMs(startedAt: string | null, endMs: number): number | null {
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start) || !Number.isFinite(endMs)) return null;
  return Math.max(0, endMs - start);
}

/** Mounted only while setup runs, so finished setups never subscribe to the tick. */
function LiveElapsed({ startedAt }: { startedAt: string }) {
  const m = useMessages();
  const elapsed = elapsedMs(startedAt, useNowSecond());
  return elapsed === null ? null : <>{formatDuration(elapsed, m)}</>;
}

/** A finished duration, or a ticking one while setup is still running. */
function Elapsed({
  startedAt,
  endedAt,
  live,
}: {
  startedAt: string | null;
  endedAt: string | null;
  live: boolean;
}) {
  const m = useMessages();
  if (!startedAt) return null;
  if (endedAt) {
    const elapsed = elapsedMs(startedAt, Date.parse(endedAt));
    return elapsed === null ? null : <>{formatDuration(elapsed, m)}</>;
  }
  return live ? <LiveElapsed startedAt={startedAt} /> : null;
}

function StageIcon({ status }: { status: WorktreeSetupStage["status"] }) {
  const className = "size-4 shrink-0 stroke-2";
  switch (status) {
    case "done":
      return (
        <CheckCircleIcon
          aria-hidden
          className={cn(
            className,
            "text-success-foreground motion-safe:transition-[scale,opacity] motion-safe:duration-200 motion-safe:ease-out motion-safe:starting:scale-50 motion-safe:starting:opacity-0",
          )}
        />
      );
    case "running":
      return <Spinner size="md" className="shrink-0 text-foreground" />;
    case "failed":
      return <XCircleIcon aria-hidden className={cn(className, "text-destructive-foreground")} />;
    case "warning":
      return <WarningCircleIcon aria-hidden className={cn(className, "text-warning-foreground")} />;
    case "skipped":
      return <MinusIcon aria-hidden className={className} />;
    case "pending":
      return <CircleDashedIcon aria-hidden className={className} />;
  }
}

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** Fills as steps finish. Spins with a short arc until the first step is known. */
function SetupProgressRing({ fraction }: { fraction: number | null }) {
  const filled = fraction === null ? 0.25 : Math.max(fraction, 0.04);
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      ref={fraction === null ? observeVisibleAnimation : undefined}
      className={cn(
        "size-4 shrink-0",
        fraction === null ? "motion-safe:visible-animate-spin" : "-rotate-90",
      )}
    >
      <circle
        cx="8"
        cy="8"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="2"
        className="stroke-muted-foreground/25"
      />
      <circle
        cx="8"
        cy="8"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={RING_CIRCUMFERENCE * (1 - filled)}
        className="stroke-foreground motion-safe:transition-[stroke-dashoffset] motion-safe:duration-300 motion-safe:ease-out"
      />
    </svg>
  );
}

/** The header above the steps while a worktree is created, before and after its steps arrive. */
export function WorktreeSetupHeader({ snapshot }: { snapshot: WorktreeSetupSnapshot | null }) {
  const progress = snapshot === null ? null : worktreeSetupProgress(snapshot);
  const label = <T>Setting up worktree…</T>;
  return (
    <div className="border-b border-border/60 pb-2 pt-1">
      <div className="flex h-6 min-w-0 items-center gap-1.5 px-0.5 text-sm leading-relaxed text-muted-foreground tabular-nums">
        <span className="flex size-6 shrink-0 items-center justify-center">
          <SetupProgressRing fraction={progress?.fraction ?? null} />
        </span>
        <span
          ref={observeVisibleAnimation}
          className="relative min-w-0 overflow-hidden whitespace-nowrap"
        >
          <span className="block truncate">{label}</span>
          <ShimmerOverlay>{label}</ShimmerOverlay>
        </span>
        {snapshot !== null && progress !== null ? (
          <span className="ml-auto flex shrink-0 items-center gap-2 text-xs">
            <span>
              <T>
                Step <Var>{progress.step}</Var> of <Var>{progress.total}</Var>
              </T>
            </span>
            <span className="min-w-8 text-right">
              <LiveElapsed startedAt={snapshot.startedAt} />
            </span>
          </span>
        ) : null}
      </div>
    </div>
  );
}

function stageRowClassName(status: WorktreeSetupStage["status"]): string {
  switch (status) {
    case "failed":
      return "text-destructive-foreground";
    case "warning":
      return "text-warning-foreground";
    case "pending":
      return "text-secondary-label opacity-50";
    case "running":
      return "text-foreground";
    case "skipped":
    case "done":
      return "text-secondary-label";
  }
}

function ShimmerOverlay({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className="live-activity-focus-aligned block text-foreground">{children}</span>
      </span>
    </span>
  );
}

function headerLabel(snapshot: WorktreeSetupSnapshot, resolve: MessageResolver): string {
  switch (snapshot.phase) {
    case "running":
      return resolve(msg("Setting up worktree…"));
    case "done":
      return snapshot.stages.some((stage) => stage.status === "failed")
        ? resolve(msg("Worktree ready, setup script failed"))
        : resolve(msg("Worktree ready"));
    case "failed":
      return resolve(msg("Worktree setup failed"));
    case "cancelled":
      return resolve(msg("Worktree setup cancelled"));
  }
}

function SetupHeaderRow({ snapshot }: { snapshot: WorktreeSetupSnapshot }) {
  const m = useMessages();
  const running = snapshot.phase === "running";
  const failed = snapshot.phase === "failed";
  const finishedWithFailedStage =
    snapshot.phase === "done" && snapshot.stages.some((stage) => stage.status === "failed");
  const text = headerLabel(snapshot, m);
  const tone = failed
    ? "text-destructive-foreground"
    : finishedWithFailedStage
      ? "text-warning-foreground"
      : "text-muted-foreground";
  return (
    <div className="border-b border-border/60 pb-2 pt-1">
      <div
        className={cn(
          "flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed tabular-nums",
          tone,
        )}
      >
        <span
          ref={running ? observeVisibleAnimation : undefined}
          className="relative min-w-0 shrink overflow-hidden whitespace-nowrap"
        >
          <span className="block truncate">{text}</span>
          {running ? <ShimmerOverlay>{text}</ShimmerOverlay> : null}
        </span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground empty:hidden">
          <Elapsed startedAt={snapshot.startedAt} endedAt={snapshot.endedAt} live={running} />
        </span>
      </div>
    </div>
  );
}

function StageRow({
  stage,
  setupRunning,
  setupEndedAt,
  scriptName,
}: {
  stage: WorktreeSetupStage;
  setupRunning: boolean;
  setupEndedAt: string | null;
  scriptName: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const label =
    stage.id === "setup-script" && scriptName ? scriptName : worktreeSetupStageLabel(stage.id, m);
  const running = stage.status === "running";
  const trailing =
    stage.status === "pending"
      ? null
      : stage.status === "skipped"
        ? (stage.detail ?? gt("skipped", { $context: "worktree setup stage status" }))
        : stage.id === "checkout" && running && stage.percent !== null
          ? `${stage.percent}%`
          : stage.detail;
  return (
    <WorkLogRow
      data-worktree-setup-stage={stage.id}
      data-worktree-setup-status={stage.status}
      icon={
        <span className={cn("text-icon-muted", stage.status === "pending" && "opacity-50")}>
          <StageIcon status={stage.status} />
        </span>
      }
      label={
        <span
          ref={running ? observeVisibleAnimation : undefined}
          className={cn("relative block truncate", stageRowClassName(stage.status))}
        >
          {label}
          {running ? <ShimmerOverlay>{label}</ShimmerOverlay> : null}
        </span>
      }
      trailing={
        <>
          {trailing ? (
            <span className="max-w-1/2 min-w-0 truncate text-xs text-muted-foreground tabular-nums">
              {trailing}
            </span>
          ) : null}
          {stage.status !== "skipped" && stage.status !== "pending" ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums empty:hidden">
              <Elapsed
                startedAt={stage.startedAt}
                // A stage interrupted by the setup ending stops with it.
                endedAt={stage.endedAt ?? setupEndedAt}
                live={setupRunning}
              />
            </span>
          ) : null}
        </>
      }
    />
  );
}

const OUTPUT_TAIL_LINES = 4;
const OUTPUT_TAIL_SLOTS = Array.from({ length: OUTPUT_TAIL_LINES }, (_, slot) => slot);

function OutputTail({ lines, failed }: { lines: ReadonlyArray<string>; failed: boolean }) {
  const rows = OUTPUT_TAIL_SLOTS.map((slot) => ({
    slot,
    line: lines[lines.length - OUTPUT_TAIL_LINES + slot] ?? "",
  }));
  return (
    <pre
      className={cn(
        "mb-1 ml-8 overflow-hidden rounded-md border px-2.5 py-1.5 font-mono text-2xs leading-relaxed select-text",
        failed
          ? "border-destructive/20 bg-error-surface text-destructive-foreground"
          : "border-border bg-code text-muted-foreground",
      )}
    >
      {rows.map(({ slot, line }) => (
        <div key={slot} className="truncate whitespace-pre">
          {line.length === 0 ? "\u00a0" : line}
        </div>
      ))}
    </pre>
  );
}

function SetupDetails({ snapshot }: { snapshot: WorktreeSetupSnapshot }) {
  return (
    <dl className="mt-1 mb-1.5 ml-8 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
      {snapshot.branch ? (
        <>
          <dt className="text-foreground/80">
            <T>Branch</T>
          </dt>
          <dd className="min-w-0 font-mono">
            <MiddleTruncate value={snapshot.branch} className="flex" />
          </dd>
        </>
      ) : null}
      {snapshot.baseRef ? (
        <>
          <dt className="text-foreground/80">
            <T context="git base branch">Base</T>
          </dt>
          <dd className="min-w-0 font-mono">
            <MiddleTruncate value={snapshot.baseRef} className="flex" />
          </dd>
        </>
      ) : null}
      {snapshot.worktreePath ? (
        <>
          <dt className="text-foreground/80">
            <T>Path</T>
          </dt>
          <dd className="min-w-0 font-mono">
            <MiddleTruncate value={snapshot.worktreePath} className="flex" />
          </dd>
        </>
      ) : null}
      {snapshot.setupScript ? (
        <>
          <dt className="text-foreground/80">
            <T context="setup script">Setup</T>
          </dt>
          <dd className="truncate font-mono">{snapshot.setupScript.command}</dd>
        </>
      ) : null}
    </dl>
  );
}

function CollapsedSummaryRow({ snapshot }: { snapshot: WorktreeSetupSnapshot }) {
  const m = useMessages();
  const status: WorktreeSetupStage["status"] =
    snapshot.phase === "failed" || snapshot.phase === "cancelled"
      ? "failed"
      : snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed")
        ? "failed"
        : "done";
  const label = headerLabel(snapshot, m);
  return (
    <WorkLogRow
      data-worktree-setup-stage="summary"
      data-worktree-setup-status={status}
      icon={
        <span className="text-icon-muted">
          <StageIcon status={status} />
        </span>
      }
      label={<span className={stageRowClassName(status)}>{label}</span>}
      trailing={
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums empty:hidden">
          <Elapsed startedAt={snapshot.startedAt} endedAt={snapshot.endedAt} live={false} />
        </span>
      }
    />
  );
}

export function WorktreeSetupCard({
  snapshot,
  onCancel,
  onWorkLocally,
  onOpenTerminal,
  embedded = false,
}: WorktreeSetupCardProps & {
  embedded?: boolean;
}) {
  const gt = useGT();
  const running = snapshot.phase === "running";
  const [detailsOpen, setDetailsOpen] = useState(false);
  const setupStage = snapshot.stages.find((stage) => stage.id === "setup-script");
  const canStop = canCancelWorktreeSetup(snapshot);
  const showTerminal = onOpenTerminal && setupStage && setupStage.status !== "pending";
  const collapsed = embedded && !running;
  const showHeader = !embedded && !running && snapshot.phase !== "done";
  const showTail =
    setupStage !== undefined &&
    (setupStage.status === "failed" ||
      (setupStage.status === "running" && setupStage.tail.length > 0));

  return (
    <section aria-label={gt("Worktree setup")} data-worktree-setup-phase={snapshot.phase}>
      {showHeader ? <SetupHeaderRow snapshot={snapshot} /> : null}
      {collapsed ? (
        <CollapsedSummaryRow snapshot={snapshot} />
      ) : (
        <div className={cn("flex flex-col gap-1", showHeader && "pt-1.5")}>
          {snapshot.stages.map((stage, index) => (
            <div key={stage.id} className="relative">
              {index < snapshot.stages.length - 1 ? (
                <span
                  aria-hidden
                  className={cn(
                    "absolute top-[1.375rem] -bottom-0.5 left-[calc(0.875rem-0.5px)] w-px",
                    stage.status === "done" ? "bg-success-foreground/40" : "bg-border",
                  )}
                />
              ) : null}
              <StageRow
                stage={stage}
                setupRunning={running}
                setupEndedAt={snapshot.endedAt}
                scriptName={snapshot.setupScript?.name ?? null}
              />
              {stage.id === "setup-script" && showTail ? (
                <OutputTail lines={stage.tail} failed={stage.status === "failed"} />
              ) : null}
            </div>
          ))}
        </div>
      )}

      {snapshot.phase === "failed" && snapshot.error ? (
        <p className="mt-1 ml-8 text-xs text-muted-foreground">{snapshot.error}</p>
      ) : null}

      <div className="mt-0.5 ml-[calc(--spacing(6)+2px-(--spacing(2)-1px))] flex flex-wrap items-center gap-0.5">
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
        >
          {detailsOpen ? <CaretDownIcon aria-hidden /> : <CaretRightIcon aria-hidden />}
          <T>Details</T>
        </Button>
        {showTerminal ? (
          <Button type="button" size="xs" variant="ghost-muted" onClick={onOpenTerminal}>
            <TerminalIcon aria-hidden />
            <T>Open terminal</T>
          </Button>
        ) : null}
        {onWorkLocally && canStop ? (
          <Button type="button" size="xs" variant="ghost-muted" onClick={onWorkLocally}>
            <LaptopIcon aria-hidden />
            <T>Work locally</T>
          </Button>
        ) : null}
        {onCancel && canStop ? (
          <Button type="button" size="xs" variant="ghost-muted" onClick={onCancel}>
            <XIcon aria-hidden />
            <T>Cancel</T>
          </Button>
        ) : null}
      </div>
      {detailsOpen ? <SetupDetails snapshot={snapshot} /> : null}
    </section>
  );
}
