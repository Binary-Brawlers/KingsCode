import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@kingscode/client-runtime/state/runtime";
import { composerRunsDraftLocally } from "@kingscode/client-runtime/state/composer-dispatch";
import { parseSendLaterCommand } from "@kingscode/client-runtime/send-later-command";
import {
  sendLaterPresets,
  type SendLaterPresetId,
} from "@kingscode/client-runtime/send-later-time";
import {
  AuthOrchestrationOperateScope,
  isUnknownUnionMember,
  ScheduledMessageClientRequestId,
  type EnvironmentId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledMessage,
  type ScheduledMessageCreateInput,
  type ScheduledMessageTrigger,
  type ThreadId,
  type TurnId,
} from "@kingscode/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@kingscode/client-runtime/state/shell";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@kingscode/shared/composerContextReferences";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useState } from "react";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftThreadEnvMode,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { buildMessageContext } from "../../lib/composerContextRecords";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import { readWorktreeBaseBranch } from "../../worktreeRepositoryChoiceStore";
import {
  boundAttachmentIds,
  buildExpiredTerminalContextToastCopy,
  deriveComposerSendState,
  deriveComposerSendTitle,
  formatOutgoingPrompt,
  planComposerTurn,
  snapshotComposerSend,
  type ComposerSendSnapshot,
} from "../ChatView.logic";
import {
  draftSendState,
  liveAttachmentCapabilities,
  prepareTurnAttachments,
  restoreComposerDraft,
  startDraftAttachmentUploads,
  warnStrandedThreadContext,
  withReplyReference,
} from "../chat/chatViewSend";
import { composerDraftContentChanged } from "../chat/composerSend.logic";
import { pendingDraftWork } from "../chat/pendingDraftWork";
import { holdComposerSend } from "../chat/preparingComposerImages";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  isUnconfirmedScheduleError,
  scheduleErrorMessage,
  sendLaterCorrectionNotice,
  usageResetOptions,
} from "./scheduledMessages.logic";
import { requestSendLaterTrigger, type SendLaterMode } from "./sendLaterRequest";
import { useScheduledMessageCapability } from "./useScheduledMessages";
import { localTimeZone, useScheduleTimeFormat } from "./useScheduleTimeFormat";

interface ScheduleMessageInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadBranch: string | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  readonly activeMessageCount: number;
  readonly isServerThread: boolean;
  readonly isLocalDraftThread: boolean;
  readonly isGitRepo: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly sendEnvMode: DraftThreadEnvMode;
  readonly startFromOrigin: boolean;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly promptRef: { current: string };
  readonly isEditingQueuedMessage: boolean;
  readonly answeringQuestion: boolean;
  readonly multipleModels: boolean;
  /** `/clear` is armed; a scheduled message would go into the old session. */
  readonly freshSession: boolean;
  /** Still loading the thread, reverting it, or choosing the machine a new thread runs on. */
  readonly settling: boolean;
  readonly environmentUnavailable: boolean;
  readonly readPendingEnvironmentChange: () => unknown;
  /** The usage limit this thread stopped on, while it lasts. */
  readonly stoppedByLimit: { readonly turnId: TurnId; readonly resetsAtMs: number } | null;
  readonly setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
}

const notify = (title: string, description?: string) =>
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title,
      ...(description === undefined ? {} : { description }),
    }),
  );

/**
 * Schedules what the composer holds instead of sending it. The draft leaves the composer only
 * once the daemon has saved the message, and nothing here ever falls back to sending now.
 */
export function useScheduleMessage(input: ScheduleMessageInput) {
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread,
    activeProject,
    composerRef,
    composerDraftTarget,
    promptRef,
    setThreadError,
  } = input;
  const capability = useScheduledMessageCapability(environmentId);
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const format = useScheduleTimeFormat();
  const navigate = useNavigate();
  const create = useAtomCommand(serverEnvironment.createScheduledMessage, { reportFailure: false });
  const cancel = useAtomCommand(serverEnvironment.cancelScheduledMessage, { reportFailure: false });
  const [scheduling, setScheduling] = useState(false);

  /** Why this composer can't schedule at all right now, whatever it holds. */
  const blockedReason: string | null = input.answeringQuestion
    ? m(msg("Answer the agent's question first."))
    : input.isEditingQueuedMessage
      ? m(msg("Finish editing the queued message first."))
      : input.multipleModels
        ? m(msg("Choose a single model to schedule this message."))
        : input.freshSession
          ? m(msg("Send the first message of a fresh session now."))
          : input.environmentUnavailable
            ? m(msg("The environment is not connected."))
            : null;

  const putBack = (snapshot: ComposerSendSnapshot) => {
    restoreComposerDraft(composerDraftTarget, snapshot);
    if (currentRouteThreadKeyRef.current !== routeThreadKey) return;
    const prompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    promptRef.current = prompt;
    composerRef.current?.resetCursorState({ prompt });
  };

  /** `snapshot` is null when the composer still holds what was scheduled. */
  const undo = async (message: ScheduledMessage, snapshot: ComposerSendSnapshot | null) => {
    const result = await cancel({
      environmentId,
      input: { id: message.id, expectedRevision: message.revision },
    });
    if (result._tag === "Success") {
      if (snapshot !== null) putBack(snapshot);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not undo")),
        description: scheduleErrorMessage(squashAtomCommandFailure(result), m),
      }),
    );
  };

  const announce = (
    message: ScheduledMessage,
    snapshot: ComposerSendSnapshot,
    keptNewerDraft: boolean,
  ) => {
    const { trigger, dueAtMs } = message;
    const triggerType = isUnknownUnionMember(trigger) ? null : trigger.type;
    const title =
      triggerType === "after_turn"
        ? m(msg("Scheduled for when the other thread's turn succeeds"))
        : triggerType === "usage_reset"
          ? m(msg("Scheduled for when usage resets"))
          : m(
              msg("Scheduled · {time}", {
                time: dueAtMs === null ? "" : format.time(dueAtMs, Date.now()),
              }),
            );
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "success",
        title,
        ...(keptNewerDraft
          ? { description: m(msg("What you typed meanwhile is still in the composer.")) }
          : {}),
        timeout: 10_000,
        actionProps: {
          children: m(msg("Undo")),
          onClick: () => {
            toastManager.close(toastId);
            void undo(message, keptNewerDraft ? null : snapshot);
          },
        },
      }),
    );
  };

  const save = async (request: ScheduledMessageCreateInput) => {
    const first = await create({ environmentId, input: request });
    // The same request ID returns the saved message, so asking again cannot save it twice.
    return first._tag === "Failure" && isUnconfirmedScheduleError(squashAtomCommandFailure(first))
      ? create({ environmentId, input: request })
      : first;
  };

  const schedule = async (
    chooseTrigger: () => ScheduledMessageTrigger | null | Promise<ScheduledMessageTrigger | null>,
    promptOverride?: string,
  ) => {
    if (blockedReason !== null) {
      notify(m(msg("Message not scheduled")), blockedReason);
      return;
    }
    const sendInFlight = draftSendState(routeThreadKey).sendInFlight;
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !activeThread ||
      input.settling ||
      input.readPendingEnvironmentChange() !== null ||
      sendInFlight.current
    ) {
      notify(
        m(msg("Message not scheduled")),
        m(msg("KingsCode is still getting ready. Try again in a moment.")),
      );
      return;
    }
    if (!activeProject) {
      notify(
        m(msg("Choose a project first")),
        m(msg("This draft no longer points to an available project.")),
      );
      return;
    }
    const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    if (
      (promptOverride ?? promptRef.current).trim() === "" &&
      !(draft && composerDraftHasUserContent({ ...draft, prompt: "" }))
    ) {
      notify(m(msg("Write a message to schedule first")));
      return;
    }
    const trigger = await chooseTrigger();
    if (trigger === null) {
      if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
      return;
    }
    const held = holdComposerSend(composerDraftTarget);
    if (held && (await held).status === "cancelled") return;
    if (pendingDraftWork.has(composerTargetKey(composerDraftTarget))) {
      notify(
        m(msg("Still bringing attached context into this message.")),
        m(msg("Schedule it again once its chip resolves.")),
      );
      return;
    }
    // The composer's settings are read from the screen, which may show another thread by now.
    const context =
      currentRouteThreadKeyRef.current === routeThreadKey
        ? composerRef.current?.getSendContext()
        : undefined;
    if (!context) return;
    if (!context.providerAvailable) {
      notify(m(msg("Message not scheduled")), m(msg("Choose an available agent first.")));
      return;
    }
    const draftAtSchedule = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    const replyTo = draftAtSchedule?.replyTo ?? null;
    const typed = promptOverride ?? promptRef.current;
    const { sendableTerminalContexts, expiredTerminalContextCount, hasSendableContent } =
      deriveComposerSendState({
        prompt: typed,
        imageCount: context.images.length + context.files.length,
        terminalContexts: context.terminalContexts,
        elementContextCount:
          context.previewAnnotations.length +
          context.reviewComments.length +
          context.threadContexts.length +
          context.environmentContexts.length,
      });
    if (!hasSendableContent) {
      if (expiredTerminalContextCount > 0) {
        const copy = buildExpiredTerminalContextToastCopy(expiredTerminalContextCount, "empty");
        notify(copy.title, copy.description);
      } else notify(m(msg("Write a message to schedule first")));
      return;
    }
    if (
      composerRunsDraftLocally({
        text: typed,
        holdsOnlyText: true,
        sideChat: true,
        usageLimits: true,
        codexFeedback: true,
        freshSession: true,
      })
    ) {
      notify(m(msg("KingsCode's own commands can't be scheduled")));
      return;
    }
    const prompt = withReplyReference(typed, replyTo);
    if (
      warnStrandedThreadContext({
        text: prompt,
        records: context.threadContexts,
        environmentId,
        linkedEnvironments,
      })
    ) {
      return;
    }
    const snapshot = snapshotComposerSend({
      ...context,
      prompt,
      sendableTerminalContexts,
      replyTo,
    });
    const plan = planComposerTurn({
      messageText: snapshot.messageText,
      sendQueuesBehindSetup: false,
      isServerThread: input.isServerThread,
      activeMessageCount: input.activeMessageCount,
      sendEnvMode: input.sendEnvMode,
      worktreePath: activeThread.worktreePath,
      activeThreadBranch: input.activeThreadBranch,
      projectIsGitRepo: input.isGitRepo,
      plainProjectBaseBranch: readWorktreeBaseBranch(activeProject),
      isScratchProject: input.activeProjectIsScratch,
      resumeCompactionTokens: null,
      keepFullHistory: true,
      phase: "ready",
      dispatchMode: "auto",
      freshContext: false,
    });
    if (plan.missingWorktreeBaseBranch) {
      setThreadError(
        activeThread.id,
        m(msg("Select a base branch before scheduling in New worktree mode.")),
      );
      return;
    }
    if (input.isServerThread && plan.baseBranchForWorktree !== null) {
      notify(
        m(msg("Message not scheduled")),
        m(
          msg("This thread's worktree is made when you send its first message. Send that one now."),
        ),
      );
      return;
    }
    const text = formatOutgoingPrompt({
      provider: context.selectedProvider,
      model: context.selectedModel,
      models: context.selectedProviderModels,
      effort: context.selectedPromptEffort,
      text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    });
    if (composerRef.current?.validateProviderInput(text) === false) return;
    const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files);
    if (capabilities.fileBlockReason !== null) {
      setThreadError(activeThread.id, capabilities.fileBlockReason);
      return;
    }

    sendInFlight.current = true;
    setScheduling(true);
    const saved = await settlePromise(async (): Promise<ScheduledMessage | null> => {
      // Nobody may be there to approve a project's worktree commands when the message is due.
      if (plan.baseBranchForWorktree !== null) {
        const approval = await ensureWorktreeLayoutApproved({
          environmentId,
          projectId: activeProject.id,
          projectTitle: activeProject.title,
        });
        if (approval.status === "cancelled") return null;
        if (approval.status === "blocked") throw new Error(approval.message);
      }
      startDraftAttachmentUploads({
        environmentId,
        attachments: snapshot.attachments,
        draftTarget: composerDraftTarget,
      });
      const attachments = await prepareTurnAttachments({
        environmentId,
        attachments: snapshot.attachments,
        usesAttachmentUploads: true,
        draftTarget: composerDraftTarget,
      });
      if (input.isServerThread) {
        // The message goes out only while the thread is no more permissive than saved here.
        const settings = await input.persistThreadSettingsForNextTurn({
          threadId: activeThread.id,
          createdAt: new Date().toISOString(),
          runtimeMode: input.runtimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
        });
        if (settings._tag === "Failure") throw squashAtomCommandFailure(settings);
      }
      const attachmentIds = boundAttachmentIds(attachments, snapshot.attachments);
      const modes = { runtimeMode: input.runtimeMode, interactionMode: DEFAULT_INTERACTION_MODE };
      const result = await save({
        clientRequestId: ScheduledMessageClientRequestId.make(randomUUID()),
        projectId: activeProject.id,
        trigger,
        destination: input.isLocalDraftThread
          ? {
              type: "new_thread",
              title: deriveComposerSendTitle(snapshot),
              ...modes,
              workspaceMode:
                plan.baseBranchForWorktree !== null || activeThread.worktreePath !== null
                  ? "worktree"
                  : "local",
              // A new worktree gets its own branch, named when it is made.
              branch: plan.baseBranchForWorktree === null ? input.activeThreadBranch : null,
              baseRef: plan.baseBranchForWorktree,
              worktreePath: activeThread.worktreePath,
              startFromOrigin: plan.baseBranchForWorktree === null ? null : input.startFromOrigin,
            }
          : { type: "thread", threadId: activeThread.id, ...modes },
        submission: {
          version: 2,
          text,
          context:
            buildMessageContext({
              ...snapshot,
              attachments: snapshot.attachments.map((attachment, index) => ({
                attachment,
                attachmentId: attachmentIds[index] ?? attachment.id,
              })),
            }) ?? null,
          attachments: attachments as ScheduledMessageCreateInput["submission"]["attachments"],
          modelSelection: context.selectedModelSelection,
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value.message;
    });
    sendInFlight.current = false;
    setScheduling(false);

    if (saved._tag === "Failure") {
      const error = squashAtomCommandFailure(saved);
      toastManager.add(
        stackedThreadToast(
          isUnconfirmedScheduleError(error)
            ? {
                type: "warning",
                title: m(msg("The message may not have been scheduled")),
                description: m(
                  msg(
                    "The environment did not answer. Check Scheduled before trying again, so it isn't sent twice.",
                  ),
                ),
                timeout: 0,
                actionProps: {
                  children: m(msg("Open Scheduled")),
                  onClick: () => void navigate({ to: "/scheduled" }),
                },
              }
            : {
                type: "error",
                title: m(msg("Message not scheduled")),
                description: scheduleErrorMessage(error, m),
              },
        ),
      );
      return;
    }
    if (saved.value === null) return;

    // Only what was scheduled leaves the composer; anything typed since stays.
    const draftNow = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    const keepsNewerDraft = composerDraftContentChanged(draftAtSchedule, draftNow);
    if (!keepsNewerDraft) {
      useComposerDraftStore.getState().clearComposerContent(composerDraftTarget);
      releaseDraftAttachments(snapshot.attachments);
      for (const image of snapshot.images) {
        if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
      }
      if (currentRouteThreadKeyRef.current === routeThreadKey) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }
    }
    setThreadError(activeThread.id, null);
    announce(saved.value, snapshot, keepsNewerDraft);
  };

  const askWhen = (
    mode: SendLaterMode,
    extra?: Partial<Parameters<typeof requestSendLaterTrigger>[0]>,
  ) => {
    const selection = composerRef.current?.getSendContext().selectedModelSelection;
    const provider = appAtomRegistry
      .get(serverEnvironment.providersValueAtom(environmentId))
      ?.find((candidate) => candidate.instanceId === selection?.instanceId);
    return requestSendLaterTrigger({
      environmentId,
      mode,
      destinationThreadId: input.isServerThread ? (activeThread?.id ?? null) : null,
      usageResets:
        selection === undefined
          ? []
          : usageResetOptions({
              nowMs: Date.now(),
              providerInstanceId: selection.instanceId,
              model: selection.model,
              usageLimits: provider?.usageLimits,
              stopped:
                input.stoppedByLimit && activeThread
                  ? { threadId: activeThread.id, ...input.stoppedByLimit }
                  : null,
            }),
      ...extra,
    });
  };

  const schedulePreset = useStableCallback((id: SendLaterPresetId) => {
    void schedule(() => {
      const timeZone = localTimeZone();
      const preset = sendLaterPresets({ nowMs: Date.now(), timeZone }).find(
        (candidate) => candidate.id === id,
      );
      return preset ? { type: "at", sendAtMs: preset.sendAtMs, timeZone } : null;
    });
  });
  const scheduleWith = useStableCallback((mode: SendLaterMode) => {
    void schedule(() => askWhen(mode));
  });

  /**
   * Takes a `/schedule` message, always asking before anything is saved. Returns false for any
   * other text, and on an environment without scheduled messages, where the command means nothing.
   */
  const takeScheduleCommand = (text: string): boolean => {
    if (capability === null || input.answeringQuestion) return false;
    const command = parseSendLaterCommand({ text, nowMs: Date.now(), timeZone: localTimeZone() });
    if (command.type === "not_a_command") return false;
    const correction = command.type === "needs_correction" ? command : null;
    // `/schedule in 45 minutes fix the tests` puts the message on the command's own line.
    const prompt = command.prompt.trim() || (correction?.suggestedPrompt ?? "");
    const mode: SendLaterMode =
      command.type === "usage_reset"
        ? "usage_reset"
        : command.type === "after_thread"
          ? "after_turn"
          : "date";
    void schedule(
      () =>
        askWhen(mode, {
          messagePreview: prompt,
          ...(command.type === "time" ? { sendAtMs: command.sendAtMs } : {}),
          ...(correction
            ? {
                notice: sendLaterCorrectionNotice(correction, m),
                candidates: correction.candidates,
                ...(correction.candidates.length === 1
                  ? { sendAtMs: correction.candidates[0] }
                  : {}),
              }
            : {}),
        }),
      prompt,
    );
    return true;
  };

  /**
   * Keeps a dictated `/schedule` message whose thread is no longer open. Nobody is there to
   * confirm the time, so it goes back into that thread's draft instead of to the agent.
   */
  const keepScheduleCommand = (text: string): boolean => {
    if (capability === null) return false;
    const command = parseSendLaterCommand({ text, nowMs: Date.now(), timeZone: localTimeZone() });
    if (command.type === "not_a_command") return false;
    useComposerDraftStore.getState().setPrompt(composerDraftTarget, text);
    notify(
      m(msg("Message not scheduled")),
      m(msg("It is still in its thread's composer. Open that thread to pick a time.")),
    );
    return true;
  };

  return {
    available: capability !== null,
    triggers: capability?.triggers ?? [],
    scheduling,
    blockedReason,
    schedulePreset,
    scheduleWith,
    takeScheduleCommand,
    keepScheduleCommand,
  };
}
