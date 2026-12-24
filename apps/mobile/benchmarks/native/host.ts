// The native side of React Native for benchmarks: it stores the Fabric shadow tree, estimates
// text and box heights, and sends the layout and scroll events that drive list virtualization.
export interface HostNode {
  readonly tag: number;
  readonly viewName: string;
  readonly props: Record<string, any>;
  readonly children: HostNode[];
}

const SCREEN_WIDTH = 390;
export const LIST_VIEWPORT_HEIGHT = 640;

/** Shadow tree operations since the last reset, and time spent simulating the native side. */
export const hostWork = { created: 0, cloned: 0, commits: 0, simulationMs: 0 };
export function resetHostWork() {
  hostWork.created = 0;
  hostWork.cloned = 0;
  hostWork.commits = 0;
  hostWork.simulationMs = 0;
}

export interface ScrollState {
  offset: number;
  contentHeight: number;
}

const scrollStates = new Map<number, ScrollState>();
const knownLayouts = new Map<number, string>();
const contentHeights = new Map<number, number>();
const commitListeners = new Set<() => void>();
let roots: HostNode[] = [];
let isLayoutScheduled = false;

export function onCommit(listener: () => void) {
  commitListeners.add(listener);
  return () => commitListeners.delete(listener);
}

function clone(node: HostNode, props: object | null, children: HostNode[]): HostNode {
  hostWork.cloned += 1;
  return {
    tag: node.tag,
    viewName: node.viewName,
    props: props ? { ...node.props, ...props } : node.props,
    children,
  };
}

export const fabricUIManager = {
  createNode(tag: number, viewName: string, _root: number, props: object | null): HostNode {
    hostWork.created += 1;
    return { tag, viewName, props: { ...props }, children: [] };
  },
  cloneNode: (node: HostNode) => clone(node, null, node.children),
  cloneNodeWithNewChildren: (node: HostNode, children: HostNode[] = []) =>
    clone(node, null, [...children]),
  cloneNodeWithNewProps: (node: HostNode, props: object) => clone(node, props, node.children),
  cloneNodeWithNewChildrenAndProps: (node: HostNode, a: any, b: any) =>
    // React passes (node, props) or (node, children, props) depending on the feature flag.
    Array.isArray(a) ? clone(node, b, [...a]) : clone(node, a, Array.isArray(b) ? [...b] : []),
  createChildSet: () => [] as HostNode[],
  appendChild(parent: HostNode, child: HostNode) {
    parent.children.push(child);
    return parent;
  },
  appendChildToSet: (set: HostNode[], child: HostNode) => void set.push(child),
  completeRoot(_root: number, set: HostNode[]) {
    hostWork.commits += 1;
    roots = set;
    if (!isLayoutScheduled) {
      isLayoutScheduled = true;
      // Native layout runs off the JS thread and reports back in a later task.
      setTimeout(runLayout, 0);
    }
  },
  registerEventHandler() {},
  setNativeProps() {},
  dispatchCommand() {},
  findNodeAtPoint() {},
  sendAccessibilityEvent() {},
  unstable_DefaultEventPriority: 32,
  unstable_DiscreteEventPriority: 2,
  unstable_ContinuousEventPriority: 8,
  unstable_IdleEventPriority: 268435456,
  unstable_getCurrentEventPriority: () => 32,
};

function flatten(style: any): Record<string, any> {
  if (!style) return {};
  return Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style;
}

/** Concatenates the text below a node. */
export function textOf(node: HostNode): string {
  return node.viewName === "RCTRawText"
    ? String(node.props.text)
    : node.children.map(textOf).join("");
}

interface Measured {
  readonly node: HostNode;
  readonly height: number;
  readonly children: { readonly y: number; readonly box: Measured }[];
}

// Committed nodes never change, so only new ones need measuring, like Yoga's own cache.
const measureCache = new WeakMap<HostNode, { width: number; measured: Measured }>();

function measure(node: HostNode, width: number): Measured {
  const cached = measureCache.get(node);
  if (cached?.width === width) return cached.measured;
  const measured = measureUncached(node, width);
  measureCache.set(node, { width, measured });
  return measured;
}

function measureUncached(node: HostNode, width: number): Measured {
  const style = flatten(node.props.style);
  if (node.viewName === "RCTText") {
    const lineHeight = style.lineHeight ?? (style.fontSize ?? 14) * 1.25;
    const perLine = Math.max(1, Math.floor(width / ((style.fontSize ?? 14) * 0.5)));
    let lines = 0;
    for (const line of textOf(node).split("\n"))
      lines += Math.max(1, Math.ceil(line.length / perLine));
    if (node.props.numberOfLines) lines = Math.min(lines, node.props.numberOfLines);
    return { node, height: lines * lineHeight + 2 * (style.paddingVertical ?? 0), children: [] };
  }
  const top = style.paddingTop ?? style.paddingVertical ?? style.padding ?? 0;
  const bottom = style.paddingBottom ?? style.paddingVertical ?? style.padding ?? 0;
  const innerWidth = width - 2 * (style.paddingHorizontal ?? style.padding ?? 0);
  const isRow = style.flexDirection === "row";
  const children: { y: number; box: Measured }[] = [];
  let y = top;
  let tallest = 0;
  for (const child of node.children) {
    const box = measure(child, innerWidth);
    if (flatten(child.props.style).position === "absolute") continue;
    if (isRow) tallest = Math.max(tallest, box.height);
    children.push({ y: isRow ? top : y + (children.length > 0 ? (style.gap ?? 0) : 0), box });
    if (!isRow) y = children.at(-1)!.y + box.height;
  }
  let height = (isRow ? top + tallest : y) + bottom;
  if (typeof style.height === "number") height = style.height;
  height = Math.max(height, style.minHeight ?? 0) + (style.marginBottom ?? 0);
  if (node.viewName === "RCTScrollView" && node.props.onContentSizeChange) {
    height = LIST_VIEWPORT_HEIGHT;
  } else if (style.maxHeight) height = Math.min(height, style.maxHeight);
  return { node, height, children };
}

function scrollEvent(state: ScrollState) {
  return {
    nativeEvent: {
      contentOffset: { x: 0, y: state.offset },
      contentSize: { width: SCREEN_WIDTH, height: state.contentHeight },
      layoutMeasurement: { width: SCREEN_WIDTH, height: LIST_VIEWPORT_HEIGHT },
      zoomScale: 1,
    },
    timeStamp: performance.now(),
  };
}

function report(measured: Measured, y: number) {
  const { node, height } = measured;
  if (node.viewName === "RCTScrollView") {
    const contentHeight = measured.children[0]?.box.height ?? 0;
    const state = scrollStateOf(node.tag);
    state.contentHeight = contentHeight;
    if (contentHeights.get(node.tag) !== contentHeight) {
      contentHeights.set(node.tag, contentHeight);
      node.props.onContentSizeChange?.(SCREEN_WIDTH, contentHeight);
    }
  }
  if (typeof node.props.onLayout === "function") {
    const key = `${y}:${height}`;
    if (knownLayouts.get(node.tag) !== key) {
      knownLayouts.set(node.tag, key);
      node.props.onLayout({
        nativeEvent: { layout: { x: 0, y, width: SCREEN_WIDTH, height } },
        persist() {},
      });
    }
  }
  for (const child of measured.children) report(child.box, child.y);
}

function runLayout() {
  isLayoutScheduled = false;
  const startedAt = performance.now();
  const measured = roots.map((root) => measure(root, SCREEN_WIDTH));
  // A phone measures off the JS thread, so callers subtract this from JS time.
  hostWork.simulationMs += performance.now() - startedAt;
  for (const root of measured) report(root, 0);
  const checksStartedAt = performance.now();
  for (const listener of commitListeners) listener();
  hostWork.simulationMs += performance.now() - checksStartedAt;
}

function scrollStateOf(tag: number) {
  let state = scrollStates.get(tag);
  if (!state) scrollStates.set(tag, (state = { offset: 0, contentHeight: 0 }));
  return state;
}

function findNode(
  nodes: readonly HostNode[],
  matches: (node: HostNode) => boolean,
): HostNode | undefined {
  for (const node of nodes) {
    if (matches(node)) return node;
    const found = findNode(node.children, matches);
    if (found) return found;
  }
}

/** Moves a scroll view and tells JS about it, as a native scroll does. */
export function scrollNative(tag: number, offset: number) {
  const state = scrollStateOf(tag);
  const next = Math.max(0, Math.min(offset, state.contentHeight - LIST_VIEWPORT_HEIGHT));
  if (next === state.offset) return;
  state.offset = next;
  setTimeout(() => {
    const node = findNode(roots, (candidate) => candidate.tag === tag);
    node?.props.onScroll?.(scrollEvent(state));
  }, 0);
}

export function screenText() {
  return roots.map(textOf).join("\n");
}

/** Whether a row containing `text` is inside its list's viewport. */
export function isTextOnScreen(text: string): boolean {
  function visit(measured: Measured, y: number, scroll: ScrollState | undefined): boolean {
    const { node } = measured;
    if (node.viewName === "RCTText" && textOf(node).includes(text)) {
      const offset = scroll?.offset ?? 0;
      return y < offset + LIST_VIEWPORT_HEIGHT && y + measured.height > offset;
    }
    const isList = node.viewName === "RCTScrollView" && node.props.onContentSizeChange;
    return measured.children.some((child) =>
      visit(child.box, isList ? child.y : y + child.y, isList ? scrollStateOf(node.tag) : scroll),
    );
  }
  return roots.some((root) => visit(measure(root, SCREEN_WIDTH), 0, undefined));
}
