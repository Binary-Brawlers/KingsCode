// Asks before a chat stopped by a usage limit continues on the user's fallback model.
import { thrownErrorMessage } from "@kingscode/client-runtime/errors";
import type {
  StartThreadTurnInput,
  UpdateThreadMetadataInput,
} from "@kingscode/client-runtime/operations";
import { resolveProviderInstanceDisplayName } from "@kingscode/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@kingscode/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2LimitRecovery,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@kingscode/contracts";
import type { resolveFallbackOffer } from "@kingscode/shared/usageLimits";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { isEditableFocused } from "../../lib/editableFocus";
import { newMessageId } from "../../lib/utils";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { draftSendState } from "./chatViewSend";
import type { LimitFallbackNotice } from "./UsageLimitRecoveryBanner";
import { threadRecordKeepsPick } from "./useApplyThreadModelPick";

const DismissedRunSchema = Schema.NullOr(Schema.String);

interface UsageLimitFallbackInput {
  readonly threadRef: ScopedThreadRef;
  readonly threadKey: string;
  /** The limit that stopped the thread; null when it is not limited or cannot take messages. */
  readonly limit: {
    readonly runId: RunId;
    readonly resetAt: string | null;
    readonly recovery: OrchestrationV2LimitRecovery | null;
    readonly limitedProvider: ServerProvider | undefined;
    readonly offer: ReturnType<typeof resolveFallbackOffer>;
  } | null;
  /** Whether the popup may open for this thread now; the banner's action does not depend on it. */
  readonly canAsk: boolean;
  readonly canContinue: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly checkoutBranch: string | null;
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
  readonly onContinued: () => void;
  readonly onChooseFallback: () => void;
}

/**
 * Continues a limited thread on the fallback the user confirmed: cancels a scheduled auto-resume,
 * switches the thread together with the messages queued for the limited model, then starts the
 * continuation. The daemon starts those messages itself once the continuation completes.
 */
export async function continueOnFallback({
  sendInFlight,
  setPending,
  threadRef,
  runId,
  scheduledResetAt,
  selection,
  modelName,
  runtimeMode,
  checkoutBranch,
  messages,
  updateThreadMetadata,
  persistThreadSettingsForNextTurn,
  startThreadTurn,
  setThreadError,
  onContinued,
}: Pick<
  UsageLimitFallbackInput,
  | "threadRef"
  | "runtimeMode"
  | "checkoutBranch"
  | "persistThreadSettingsForNextTurn"
  | "setThreadError"
  | "onContinued"
> & {
  readonly sendInFlight: { current: boolean };
  readonly setPending: (pending: boolean) => void;
  readonly runId: RunId;
  /** When the thread is set to resume by itself; null when it is not. */
  readonly scheduledResetAt: string | null;
  readonly selection: ModelSelection;
  readonly modelName: string;
  readonly messages: MessageResolver;
  readonly updateThreadMetadata: (target: {
    environmentId: EnvironmentId;
    input: UpdateThreadMetadataInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly startThreadTurn: (target: {
    environmentId: EnvironmentId;
    input: StartThreadTurnInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<void> {
  if (sendInFlight.current) return;
  sendInFlight.current = true;
  setPending(true);
  const { environmentId, threadId } = threadRef;
  setThreadError(threadId, null);
  const showFailure = (result: AtomCommandResult<unknown, unknown>, summary: string) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const detail = thrownErrorMessage(squashAtomCommandFailure(result), messages);
    setThreadError(threadId, detail ? `${summary} ${detail}` : summary);
  };
  const setAutoResume = (resetAt: string, autoResume: boolean) =>
    updateThreadMetadata({
      environmentId,
      input: { threadId, limitRecovery: { runId, resetAt, autoResume } },
    });
  // Commands settle into a result, so the lock below is always released.
  const run = async () => {
    // Cancelled first, so the daemon cannot resume the thread while it changes model.
    if (scheduledResetAt !== null) {
      const cancelled = await setAutoResume(scheduledResetAt, false);
      if (cancelled._tag === "Failure") {
        // The daemon may have cancelled it before the reply was lost.
        await setAutoResume(scheduledResetAt, true);
        showFailure(
          cancelled,
          messages(msg("Could not cancel auto-resume, so the model was not changed.")),
        );
        return;
      }
    }
    const switched = await updateThreadMetadata({
      environmentId,
      input: { threadId, modelSelection: selection, moveQueuedMessages: true },
    });
    if (switched._tag === "Failure") {
      if (scheduledResetAt !== null) await setAutoResume(scheduledResetAt, true);
      showFailure(switched, messages(msg("Could not switch to {model}.", { model: modelName })));
      return;
    }
    // An older unsent pick would otherwise take the next message back to another model.
    const draftStore = useComposerDraftStore.getState();
    draftStore.setModelSelection(threadRef, selection, { explicit: true, replaceOptions: true });
    if (threadRecordKeepsPick(selection)) {
      draftStore.releaseModelSelection(threadRef, selection);
    }
    const settings = await persistThreadSettingsForNextTurn({
      threadId,
      createdAt: new Date().toISOString(),
      ...(checkoutBranch === null ? {} : { branch: checkoutBranch }),
      runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
    });
    const sent =
      settings._tag === "Failure"
        ? settings
        : await startThreadTurn({
            environmentId,
            input: {
              threadId,
              manualContinuationOfRunId: runId,
              modelSelection: selection,
              message: { messageId: newMessageId(), role: "user", text: "", attachments: [] },
              runtimeMode,
              interactionMode: DEFAULT_INTERACTION_MODE,
              dispatchMode: "start",
            },
          });
    if (sent._tag === "Failure") {
      showFailure(
        sent,
        messages(
          msg(
            "Switched to {model}, but the chat could not continue. Send a message to try again.",
            { model: modelName },
          ),
        ),
      );
      return;
    }
    onContinued();
  };
  await run();
  sendInFlight.current = false;
  setPending(false);
}

/** The fallback choice for a limited thread: what its banner shows, and the popup that asks once. */
export function useUsageLimitFallback(input: UsageLimitFallbackInput): {
  readonly notice: LimitFallbackNotice | null;
  readonly dialog: React.ReactNode;
} {
  const { threadRef, threadKey, limit, canAsk, canContinue, runtimeMode } = input;
  const messages = useMessages();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const [dismissedRunId, setDismissedRunId] = useLocalStorage(
    `kingscode:limit-fallback-dismissed:${threadKey}`,
    null,
    DismissedRunSchema,
  );
  const [continuing, setContinuing] = useState<{
    readonly threadKey: string;
    readonly modelName: string;
  } | null>(null);
  const isContinuing = continuing?.threadKey === threadKey;
  const { sendInFlight: sendInFlightRef } = draftSendState(threadKey);
  if (limit === null) return { notice: null, dialog: null };

  const { runId, resetAt, recovery, limitedProvider, offer } = limit;
  // The switch makes the fallback the thread's own model before the turn starts.
  if (isContinuing) {
    return {
      notice: {
        refusal: null,
        modelName: continuing.modelName,
        pending: true,
        disabled: true,
        onContinue: () => {},
      },
      dialog: null,
    };
  }
  if (offer.refusal !== null) {
    return {
      notice: { refusal: offer.refusal, onChooseFallback: input.onChooseFallback },
      dialog: null,
    };
  }

  const { selection, provider } = offer;
  const modelName =
    provider.models.find((model) => model.slug === selection.model)?.name ?? selection.model;

  const onContinue = () => {
    if (!canContinue) return;
    void continueOnFallback({
      sendInFlight: sendInFlightRef,
      setPending: (pending) => {
        if (pending) {
          setDismissedRunId(runId);
          setContinuing({ threadKey, modelName });
        } else {
          setContinuing((current) => (current?.threadKey === threadKey ? null : current));
        }
      },
      threadRef,
      runId,
      scheduledResetAt:
        recovery?.runId === runId && recovery.resetAt === resetAt && recovery.autoResume
          ? resetAt
          : null,
      selection,
      modelName,
      runtimeMode,
      checkoutBranch: input.checkoutBranch,
      messages,
      updateThreadMetadata,
      persistThreadSettingsForNextTurn: input.persistThreadSettingsForNextTurn,
      startThreadTurn,
      setThreadError: input.setThreadError,
      onContinued: input.onContinued,
    });
  };

  return {
    notice: { refusal: null, modelName, pending: false, disabled: !canContinue, onContinue },
    dialog: (
      <UsageLimitFallbackDialog
        key={threadKey}
        open={canAsk && canContinue && dismissedRunId !== runId}
        limitedProviderName={
          limitedProvider ? resolveProviderInstanceDisplayName(limitedProvider) : ""
        }
        fallbackProviderName={
          provider.instanceId === limitedProvider?.instanceId
            ? null
            : resolveProviderInstanceDisplayName(provider)
        }
        modelName={modelName}
        onContinue={onContinue}
        onDecline={() => setDismissedRunId(runId)}
      />
    ),
  };
}

function UsageLimitFallbackDialog({
  open,
  limitedProviderName,
  fallbackProviderName,
  modelName,
  onContinue,
  onDecline,
}: {
  readonly open: boolean;
  readonly limitedProviderName: string;
  /** Null when the fallback is another model on the limited provider itself. */
  readonly fallbackProviderName: string | null;
  readonly modelName: string;
  readonly onContinue: () => void;
  readonly onDecline: () => void;
}) {
  const gt = useGT();
  const declineRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onDecline();
      }}
    >
      <AlertDialogPopup
        // This opens on its own, so someone may be typing: their keys must not press a button.
        initialFocus={(openType) =>
          openType === "touch" || isEditableFocused()
            ? (declineRef.current?.closest<HTMLElement>('[data-slot="alert-dialog-popup"]') ?? true)
            : declineRef.current
        }
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {gt("{provider} has reached its usage limit", { provider: limitedProviderName })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {fallbackProviderName === null
              ? gt("Continue this chat with {model}?", { model: modelName })
              : gt(
                  "Continue this chat with {model} on {provider}? The conversation so far will be sent to {provider}.",
                  { model: modelName, provider: fallbackProviderName },
                )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose ref={declineRef} render={<Button variant="outline" />}>
            <T>Not now</T>
          </AlertDialogClose>
          <Button onClick={onContinue}>{gt("Continue with {model}", { model: modelName })}</Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
