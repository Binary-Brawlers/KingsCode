import { worktreeSetupStageLabel } from "@kingscode/client-runtime/contract-labels";
import {
  canCancelWorktreeSetup,
  worktreeSetupProgress,
} from "@kingscode/client-runtime/worktree-setup";
import type { ThreadId, WorktreeSetupSnapshot, WorktreeSetupStage } from "@kingscode/contracts";
import { SymbolView, type SymbolName } from "./SymbolView.tsx";
import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";

import { spacing, useBrowserColors } from "./browserRows.tsx";
import { MeterBar } from "./meterBar.tsx";
import { ThreadActionButton } from "./threadActionButton.tsx";
import type { ThreadSession } from "./watchThread.ts";

const stageIcons = {
  pending: "circle.dotted",
  done: "checkmark.circle.fill",
  skipped: "minus.circle",
  warning: "exclamationmark.circle.fill",
  failed: "xmark.circle.fill",
} as const satisfies Record<Exclude<WorktreeSetupStage["status"], "running">, SymbolName>;

/** Shows the steps that create a thread's worktree while they run, as web's setup card does. */
export function WorktreeSetupSteps({
  session,
  threadId,
}: {
  readonly session: ThreadSession;
  readonly threadId: ThreadId;
}) {
  const colors = useBrowserColors();
  const [snapshot, setSnapshot] = useState<WorktreeSetupSnapshot | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);

  useEffect(() => {
    setSnapshot(null);
    setIsCancelling(false);
    return session.subscribeWorktreeSetup(threadId, (next) =>
      // The first read can arrive after newer live updates.
      setSnapshot((current) =>
        current && next && next.sequence < current.sequence ? current : next,
      ),
    );
  }, [session, threadId]);

  if (snapshot?.phase !== "running") return null;
  const progress = worktreeSetupProgress(snapshot);
  if (progress === null) return null;

  async function cancel() {
    setIsCancelling(true);
    // A cancel that found nothing to stop, or never arrived, can be tried again.
    const cancelled = await session.cancelWorktreeSetup(threadId).catch(() => false);
    if (!cancelled) setIsCancelling(false);
  }

  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.line }]}>
      <View style={styles.row}>
        <Text style={[styles.title, { color: colors.text }]}>Setting up worktree</Text>
        <Text style={[styles.detail, { color: colors.muted }]}>
          Step {progress.step} of {progress.total}
        </Text>
      </View>
      <MeterBar fraction={progress.fraction} color={colors.accent} />
      <View style={styles.steps}>
        {snapshot.stages.map((stage) => (
          <StageRow key={stage.id} stage={stage} />
        ))}
      </View>
      {canCancelWorktreeSetup(snapshot) && (
        <View style={styles.actions}>
          <ThreadActionButton
            label={isCancelling ? "Cancelling…" : "Cancel"}
            accessibilityLabel="Cancel worktree setup"
            disabled={isCancelling}
            onPress={() => void cancel()}
          />
        </View>
      )}
    </View>
  );
}

function StageRow({ stage }: { readonly stage: WorktreeSetupStage }) {
  const colors = useBrowserColors();
  const { status } = stage;
  const isRunning = status === "running";
  const color =
    status === "done"
      ? colors.online
      : status === "warning"
        ? colors.action
        : status === "failed"
          ? colors.danger
          : colors.muted;
  const detail =
    isRunning && stage.percent !== null
      ? `${stage.percent}%`
      : (stage.detail ?? (isRunning ? stage.tail.at(-1) : undefined));
  return (
    <View
      accessible
      accessibilityLabel={[worktreeSetupStageLabel(stage.id), status, detail]
        .filter(Boolean)
        .join(", ")}
      style={[styles.row, status === "pending" && styles.pending]}
    >
      <View style={styles.icon}>
        {isRunning ? (
          <ActivityIndicator size="small" color={colors.accent} />
        ) : (
          <SymbolView name={stageIcons[status]} size={18} tintColor={color} />
        )}
      </View>
      <Text style={[styles.label, { color: isRunning ? colors.text : colors.muted }]}>
        {worktreeSetupStageLabel(stage.id)}
      </Text>
      {detail ? (
        <Text numberOfLines={1} style={[styles.detail, { color: colors.muted }]}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    alignSelf: "stretch",
    marginHorizontal: spacing.lg,
    marginVertical: spacing.sm,
    padding: spacing.lg,
    gap: spacing.md,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  title: { flex: 1, fontSize: 16, fontWeight: "600" },
  steps: { gap: spacing.sm },
  icon: { width: 22, alignItems: "center" },
  label: { flexShrink: 0, fontSize: 15 },
  detail: { flex: 1, fontSize: 13, textAlign: "right", fontVariant: ["tabular-nums"] },
  pending: { opacity: 0.5 },
  actions: { alignItems: "flex-start" },
});
