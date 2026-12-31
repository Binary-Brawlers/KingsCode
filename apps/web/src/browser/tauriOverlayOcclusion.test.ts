import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  hasOverlappingOverlay,
  observePreviewOverlayOcclusion,
  rectsOverlap,
  type RectLike,
} from "./tauriOverlayOcclusion";

interface FakeElementOptions {
  readonly attrs?: Record<string, string>;
  readonly rect?: RectLike;
  readonly style?: Partial<CSSStyleDeclaration>;
  readonly parentElement?: FakeElement | null;
  readonly containsNodes?: ReadonlyArray<FakeElement>;
  readonly closestSheet?: FakeElement | null;
}

class FakeElement {
  readonly attrs: Map<string, string>;
  readonly rect: RectLike;
  readonly style: CSSStyleDeclaration;
  readonly parentElement: FakeElement | null;
  readonly containsSet: Set<FakeElement>;
  readonly closestSheet: FakeElement | null;
  readonly ownerDocument: {
    defaultView: { getComputedStyle: (el: FakeElement) => CSSStyleDeclaration };
  };

  constructor(options: FakeElementOptions = {}) {
    this.attrs = new Map(Object.entries(options.attrs ?? {}));
    this.rect = options.rect ?? { x: 0, y: 0, width: 0, height: 0 };
    this.style = {
      display: "block",
      visibility: "visible",
      opacity: "1",
      position: "fixed",
      ...options.style,
    } as CSSStyleDeclaration;
    this.parentElement = options.parentElement ?? null;
    this.containsSet = new Set(options.containsNodes ?? []);
    this.closestSheet = options.closestSheet ?? null;
    this.ownerDocument = {
      defaultView: {
        getComputedStyle: (el: FakeElement) => el.style,
      },
    };
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  contains(node: unknown): boolean {
    return node === this || this.containsSet.has(node as FakeElement);
  }

  closest(selector: string): FakeElement | null {
    if (selector === '[data-slot="sheet-viewport"]') {
      return this.closestSheet;
    }
    return null;
  }

  getBoundingClientRect(): DOMRect {
    return {
      left: this.rect.x,
      top: this.rect.y,
      right: this.rect.x + this.rect.width,
      bottom: this.rect.y + this.rect.height,
      x: this.rect.x,
      y: this.rect.y,
      width: this.rect.width,
      height: this.rect.height,
      toJSON: () => ({}),
    } as DOMRect;
  }
}

function fakeRoot(elements: ReadonlyArray<FakeElement>): ParentNode {
  return {
    querySelectorAll: () => elements as unknown as NodeListOf<Element>,
  } as unknown as ParentNode;
}

describe("rectsOverlap", () => {
  it("detects overlapping rectangles and ignores touching or empty rectangles", () => {
    const preview = { x: 500, y: 80, width: 400, height: 600 };
    expect(rectsOverlap(preview, { x: 850, y: 100, width: 120, height: 150 })).toBe(true);
    expect(rectsOverlap(preview, { x: 100, y: 100, width: 399, height: 100 })).toBe(false);
    // Touching edge only: not overlapping.
    expect(rectsOverlap(preview, { x: 900, y: 80, width: 100, height: 100 })).toBe(false);
    expect(rectsOverlap(preview, { x: 550, y: 100, width: 0, height: 100 })).toBe(false);
  });
});

describe("observePreviewOverlayOcclusion", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("follows an overlay's transition until it settles", () => {
    vi.stubGlobal(
      "MutationObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    class Transition {}
    vi.stubGlobal("CSSTransition", Transition);
    vi.stubGlobal("document", { body: {} });
    const page = new EventTarget();
    let frames: Array<() => void> = [];
    vi.stubGlobal(
      "window",
      Object.assign(page, {
        requestAnimationFrame: (callback: () => void) => frames.push(callback),
        cancelAnimationFrame: vi.fn(),
      }),
    );
    const nextFrame = () => {
      const due = frames;
      frames = [];
      for (const callback of due) callback();
    };
    let animations: object[] = [new Transition()];
    const toast = {
      nodeType: 1,
      isConnected: true,
      matches: () => true,
      getAnimations: () => animations,
    };
    const run = (propertyName: string) =>
      page.dispatchEvent(
        Object.defineProperty(
          Object.assign(new Event("transitionrun"), { propertyName }),
          "target",
          { value: toast },
        ),
      );
    const evaluate = vi.fn();
    const stop = observePreviewOverlayOcclusion(evaluate);

    run("background-color");
    expect(frames).toHaveLength(0);
    run("transform");
    run("opacity");
    nextFrame();
    nextFrame();
    expect(evaluate).toHaveBeenCalledTimes(2);
    // The frame that finds it at rest has checked its final place.
    animations = [];
    nextFrame();
    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(frames).toHaveLength(0);
    stop();
  });

  it("ignores unrelated updates and immediately checks opening overlays with one follow-up frame", () => {
    let mutate!: (records: MutationRecord[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "MutationObserver",
      class {
        constructor(callback: typeof mutate) {
          mutate = callback;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    const frames: FrameRequestCallback[] = [];
    const cancelFrame = vi.fn();
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
      cancelAnimationFrame: cancelFrame,
    });
    const rect = { x: 30, y: 40, width: 250, height: 180 };
    const popup = new FakeElement({
      attrs: { "data-slot": "tooltip-popup", "data-open": "" },
      style: { opacity: "0" },
      rect,
    });
    const plain = {
      nodeType: 1,
      closest: () => null,
      matches: () => false,
      querySelector: () => null,
    };
    const portal = { ...plain, querySelector: () => popup };
    const body = { ...portal };
    vi.stubGlobal("document", { body, ...fakeRoot([popup]) });
    const evaluate = vi.fn(() => hasOverlappingOverlay(rect));
    const stop = observePreviewOverlayOcclusion(evaluate);
    const attribute = (target: object, attributeName: string, oldValue: string | null = null) =>
      ({ type: "attributes", target, attributeName, oldValue }) as MutationRecord;
    const children = (addedNodes: object[], removedNodes: object[] = []) =>
      ({ type: "childList", target: body, addedNodes, removedNodes }) as unknown as MutationRecord;

    mutate([
      attribute(plain, "style"),
      attribute(plain, "class"),
      children([{ nodeType: 3 }, plain]),
    ]);
    expect(evaluate).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);

    mutate([children([portal])]);
    expect(evaluate).toHaveReturnedWith(true);
    mutate([attribute(portal, "style")]);
    mutate([attribute({ ...plain, closest: () => popup }, "data-open")]);
    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(frames).toHaveLength(1);
    frames.shift()?.(0);
    expect(evaluate).toHaveBeenCalledTimes(4);

    mutate([children([], [portal])]);
    mutate([attribute(plain, "role", "menu")]);
    expect(evaluate).toHaveBeenCalledTimes(6);
    stop();
    expect(cancelFrame).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});

describe("hasOverlappingOverlay", () => {
  const previewRect: RectLike = { x: 600, y: 60, width: 500, height: 700 };

  it("returns true when a visible menu popup overlaps the preview rect", () => {
    const popup = new FakeElement({
      attrs: { "data-slot": "menu-popup", "data-open": "" },
      rect: { x: 950, y: 50, width: 180, height: 260 },
    });
    expect(hasOverlappingOverlay(previewRect, fakeRoot([popup]))).toBe(true);
  });

  it("returns true when a modal dialog backdrop covers the preview rect", () => {
    const backdrop = new FakeElement({
      attrs: { "data-slot": "dialog-backdrop" },
      rect: { x: 0, y: 0, width: 1440, height: 900 },
    });
    expect(hasOverlappingOverlay(previewRect, fakeRoot([backdrop]))).toBe(true);
  });

  it("returns false when a popup is outside the preview rect", () => {
    const sidebarMenu = new FakeElement({
      attrs: { "data-slot": "menu-popup" },
      rect: { x: 20, y: 120, width: 220, height: 300 },
    });
    expect(hasOverlappingOverlay(previewRect, fakeRoot([sidebarMenu]))).toBe(false);
  });

  it("ignores hidden, closed, display:none, and zero-opacity overlays", () => {
    const candidates = [
      new FakeElement({
        attrs: { "data-slot": "menu-popup", hidden: "" },
        rect: previewRect,
      }),
      new FakeElement({
        attrs: { "data-slot": "menu-popup", "data-closed": "" },
        rect: previewRect,
      }),
      new FakeElement({
        attrs: { "data-slot": "dialog-popup" },
        rect: previewRect,
        style: { display: "none" },
      }),
      new FakeElement({
        attrs: { "data-slot": "tooltip-popup" },
        rect: previewRect,
        style: { opacity: "0" },
      }),
    ];
    expect(hasOverlappingOverlay(previewRect, fakeRoot(candidates))).toBe(false);
  });

  it("ignores non-floating inline listboxes", () => {
    const inlineList = new FakeElement({
      attrs: { role: "listbox" },
      rect: previewRect,
      style: { position: "static" },
    });
    expect(hasOverlappingOverlay(previewRect, fakeRoot([inlineList]))).toBe(false);
  });

  it("does not treat a preview's own enclosing sheet popup or backdrop as an occlusion", () => {
    const portal = new FakeElement();
    const sheetViewport = new FakeElement({ parentElement: portal });
    const previewSlot = new FakeElement({ closestSheet: sheetViewport });
    const sheetPopup = new FakeElement({
      attrs: { "data-slot": "sheet-popup" },
      rect: { x: 580, y: 0, width: 540, height: 900 },
      containsNodes: [previewSlot],
    });
    const sheetBackdrop = new FakeElement({
      attrs: { "data-slot": "sheet-backdrop" },
      rect: { x: 0, y: 0, width: 1440, height: 900 },
      parentElement: portal,
    });
    expect(
      hasOverlappingOverlay(
        previewRect,
        fakeRoot([sheetPopup, sheetBackdrop]),
        previewSlot as unknown as Element,
      ),
    ).toBe(false);

    // A menu opened on top of that sheet still occludes the preview.
    const menuPopup = new FakeElement({
      attrs: { "data-slot": "menu-popup" },
      rect: { x: 920, y: 80, width: 160, height: 220 },
    });
    expect(
      hasOverlappingOverlay(
        previewRect,
        fakeRoot([sheetPopup, sheetBackdrop, menuPopup]),
        previewSlot as unknown as Element,
      ),
    ).toBe(true);
  });
});
