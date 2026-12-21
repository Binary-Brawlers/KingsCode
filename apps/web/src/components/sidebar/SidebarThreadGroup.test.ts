import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  threadGroupCollapsed,
  toggleThreadGroupCollapse,
} from "@t3tools/client-runtime/state/thread-groups";
import { EnvironmentId, ThreadId, type ThreadGroup } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { removeLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import type { SidebarSection } from "../Sidebar.logic";
import {
  outlineGroupId,
  outlineSection,
  useSidebarOutlines,
  type SidebarThreadGroupOutline,
} from "./SidebarThreadGroup";

// The key SidebarThreadGroup.tsx persists collapsed groups under. It is not exported.
const COLLAPSED_GROUPS_KEY = "t3code:sidebar:collapsed-groups";
const ENVIRONMENT_ID = EnvironmentId.make("env-a");

// Only the fields the outline hook reads are set, so the cast stands in for a full shell.
function makeThread(id: string, group?: ThreadGroup) {
  return {
    id: ThreadId.make(id),
    environmentId: ENVIRONMENT_ID,
    group,
    snoozedUntil: null,
  } as unknown as EnvironmentThreadShell;
}
const threadKey = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
const work: ThreadGroup = { id: "work", name: "Work" };

// Renders the hook once on the server, where it reads from the in-memory fallback storage.
function renderOutlines(
  input: {
    sections: ReadonlyArray<readonly [SidebarSection, readonly EnvironmentThreadShell[]]>;
    routeKey?: string | null;
    threadKeys?: readonly string[];
  },
  collapsedKeys: readonly string[] = [],
) {
  if (collapsedKeys.length > 0) {
    setLocalStorageItem(COLLAPSED_GROUPS_KEY, collapsedKeys, Schema.Array(Schema.String));
  }
  const captured: { result?: ReturnType<typeof useSidebarOutlines> } = {};
  function Probe() {
    captured.result = useSidebarOutlines({
      sections: input.sections,
      routeKey: input.routeKey ?? null,
      threadKeys: input.threadKeys ?? [],
      settledThreads: [],
      loadedThreads: input.sections.flatMap(([, threads]) => threads),
    });
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  if (!captured.result) throw new Error("useSidebarOutlines did not render");
  return captured.result;
}

function collapsedOf(outlines: ReadonlyMap<string, SidebarThreadGroupOutline>, key: string) {
  const outline = outlines.get(key);
  if (!outline) throw new Error(`no outline for ${key}`);
  return outline.collapsed;
}

beforeEach(() => {
  removeLocalStorageItem(COLLAPSED_GROUPS_KEY);
});

describe("outline row ids", () => {
  it("reads the group and section from a heading's row id", () => {
    expect(outlineGroupId("group:active:work")).toBe("work");
    expect(outlineSection("group:settled:work")).toBe("settled");
  });

  it("returns nothing for a thread row id", () => {
    expect(outlineGroupId("env-a:thread-1")).toBeUndefined();
    expect(outlineSection("env-a:thread-1")).toBeUndefined();
  });
});

describe("collapse defaults and persistence", () => {
  it("starts Pinned and Active groups open and Snoozed and Settled groups closed", () => {
    expect(threadGroupCollapsed("pinned", "work", undefined)).toBe(false);
    expect(threadGroupCollapsed("active", "work", undefined)).toBe(false);
    expect(threadGroupCollapsed("snoozed", "work", undefined)).toBe(true);
    expect(threadGroupCollapsed("settled", "work", undefined)).toBe(true);
  });

  it("shares one collapse choice between Pinned and Active", () => {
    const collapsed = toggleThreadGroupCollapse([], "active", "work");
    expect(threadGroupCollapsed("active", "work", new Set(collapsed))).toBe(true);
    expect(threadGroupCollapsed("pinned", "work", new Set(collapsed))).toBe(true);
    expect(toggleThreadGroupCollapse(collapsed, "pinned", "work")).toEqual([]);
  });

  it("keeps Snoozed and Settled choices separate from each other", () => {
    const expandedSnoozed = toggleThreadGroupCollapse([], "snoozed", "work");
    expect(threadGroupCollapsed("snoozed", "work", new Set(expandedSnoozed))).toBe(false);
    expect(threadGroupCollapsed("settled", "work", new Set(expandedSnoozed))).toBe(true);
  });

  it("keeps a group's collapse choice when it moves between Pinned and Active", () => {
    const threads = [makeThread("t1", work)];
    const beforeMove = renderOutlines({ sections: [["active", threads]] }, ["work"]);
    const afterMove = renderOutlines({ sections: [["pinned", threads]] }, ["work"]);
    expect(collapsedOf(beforeMove.outlines, threadKey(threads[0]!))).toBe(true);
    expect(collapsedOf(afterMove.outlines, threadKey(threads[0]!))).toBe(true);
  });

  it("applies the Snoozed default to a group stored under its section key", () => {
    const threads = [makeThread("t1", work)];
    const defaultOutlines = renderOutlines({ sections: [["snoozed", threads]] });
    const expandedOutlines = renderOutlines({ sections: [["snoozed", threads]] }, [
      "snoozed:work",
    ]);
    expect(collapsedOf(defaultOutlines.outlines, threadKey(threads[0]!))).toBe(true);
    expect(collapsedOf(expandedOutlines.outlines, threadKey(threads[0]!))).toBe(false);
  });
});

describe("collapsed group traversal", () => {
  it("keeps the open thread in a collapsed group in the ordered thread keys", () => {
    const open = makeThread("open", work);
    const hidden = makeThread("hidden", work);
    const ungrouped = makeThread("plain");
    const keys = [open, hidden, ungrouped].map(threadKey);
    const { orderedThreadKeys } = renderOutlines(
      {
        sections: [["active", [open, hidden, ungrouped]]],
        routeKey: threadKey(open),
        threadKeys: keys,
      },
      ["work"],
    );
    expect(orderedThreadKeys).toEqual([threadKey(open), threadKey(ungrouped)]);
  });
});
