import { createFileRoute } from "@tanstack/react-router";

import { threadKey } from "@kingscode/client-runtime/state/entities";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { environmentThreadShells, environmentThreadStateAtom } from "../state/threads";
import { resolveThreadRouteRef } from "../threadRoutes";

// Keyboard navigation and history traversal have no pointer intent to warm
// the thread. Share the same cache read with ChatView while the route loads.
function warmThread(params: { environmentId: string; threadId: string }, signal: AbortSignal) {
  const ref = resolveThreadRouteRef(params);
  if (!ref || signal.aborted) return;
  const shell = readThreadShell(ref);
  if (!shell || shell.archivedAt || shell.deletedAt) return;
  if (appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom).has(threadKey(ref))) return;
  const unmount = appAtomRegistry.mount(
    environmentThreadStateAtom(ref.environmentId, ref.threadId),
  );
  const release = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", release);
    unmount();
  };
  // Bound the hold even if a redirect prevents ChatView taking over.
  const timer = setTimeout(release, 1_000);
  signal.addEventListener("abort", release, { once: true });
}

// The _chat layout owns ChatView so draft promotion keeps it mounted.
export const Route = createFileRoute("/_chat/$environmentId/$threadId")({
  beforeLoad: ({ params, abortController, preload }) => {
    if (!preload) warmThread(params, abortController.signal);
  },
  component: () => null,
});
