import { thrownErrorMessage } from "@kingscode/client-runtime/errors";
import {
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import type { OrchestrationV2ThreadTranscript, ScopedThreadRef } from "@kingscode/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "./components/ui/toast";
import { m } from "./i18n/messages";
import { saveTextFile } from "./lib/saveTextFile";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "./state/threads";
import { loadWholeThread, threadMarkdown, threadMarkdownFilename } from "./threadExport.logic";

const LOAD_TIMEOUT_MS = 30_000;

type LoadedThread = OrchestrationV2ThreadTranscript & { readonly hasMoreHistory: boolean };
type ThreadRead = LoadedThread | "unavailable" | null;

/** Reads every turn of a thread on any connected machine, also when it is not open. */
export async function readWholeThread(
  ref: ScopedThreadRef,
): Promise<OrchestrationV2ThreadTranscript> {
  // Not the "quiet" thread: that one leaves out text an agent is still writing.
  const snapshotAtom = Atom.make((get): ThreadRead => {
    const state = get(environmentThreadDetails.stateAtom(ref));
    const thread = Option.getOrNull(state.data);
    if (state.status === "deleted") return "unavailable";
    if (thread === null) return Option.isNone(state.error) ? null : "unavailable";
    if (state.history.loading) return null;
    return {
      threadId: ref.threadId,
      title: thread.thread.title,
      updatedAt: thread.updatedAt,
      items: thread.visibleTurnItems,
      hasMoreHistory: state.history.hasMoreHistory,
    };
  });
  // Keeps the thread open between pages, also when it is not the one on screen.
  const unmount = appAtomRegistry.mount(snapshotAtom);
  try {
    return await loadWholeThread({
      readThread: () => settledThread(snapshotAtom),
      loadEarlier: async () => {
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.loadEarlierHistory,
          { environmentId: ref.environmentId, input: { threadId: ref.threadId } },
          { label: "load thread history to export", reportFailure: false },
        );
        return result._tag === "Success" ? result.value._tag : "error";
      },
    });
  } finally {
    unmount();
  }
}

function settledThread(atom: Atom.Atom<ThreadRead>): Promise<LoadedThread> {
  return new Promise((resolve, reject) => {
    const cleanups: Array<() => void> = [];
    const check = (value: ThreadRead) => {
      if (value === null) return;
      for (const cleanup of cleanups) cleanup();
      if (value === "unavailable") reject(unavailable());
      else resolve(value);
    };
    const current = appAtomRegistry.get(atom);
    if (current !== null) return check(current);
    const timer = setTimeout(() => {
      for (const cleanup of cleanups) cleanup();
      reject(unavailable());
    }, LOAD_TIMEOUT_MS);
    cleanups.push(() => clearTimeout(timer), appAtomRegistry.subscribe(atom, check));
  });
}

function unavailable(): Error {
  return new Error(m(msg("This thread could not be loaded.")));
}

/** Saves the whole thread as a Markdown file, and tells the user while it loads or if it fails. */
export async function exportThreadAsMarkdown(ref: ScopedThreadRef, title: string): Promise<void> {
  // A long thread loads page by page first.
  const loadingToast = toastManager.add({
    type: "loading",
    title: m(msg("Exporting thread…")),
    timeout: 0,
  });
  const result = await settlePromise(async () => {
    const markdown = threadMarkdown({ ...(await readWholeThread(ref)), title });
    toastManager.close(loadingToast);
    return saveTextFile(threadMarkdownFilename(title), markdown, "text/markdown;charset=utf-8");
  });
  toastManager.close(loadingToast);
  if (result._tag === "Success") return;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Failed to export thread")),
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    }),
  );
}
