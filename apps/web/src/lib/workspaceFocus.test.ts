import { afterEach, expect, it, vi } from "vite-plus/test";
import { createWorkspaceFocusController } from "./workspaceFocus";

vi.mock("../contextMenuFallback", () => ({ dismissContextMenu: () => {} }));
vi.mock("../rightPanelStore", () => ({ useRightPanelStore: {} }));

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const doc = Object.assign(new EventTarget(), { activeElement: null as ElementStub | null });
  class ElementStub {
    dataset: Record<string, string> = {};
    isConnected = true;
    tabIndex = 0;
    tagName = "BUTTON";
    id = "";
    matches = (selector: string) => selector === "button";
    closest = (selector: string): ElementStub | null =>
      selector === "[data-workspace-area]" ? area : null;
    getAttribute = () => null;
    getRootNode = () => doc;
    getClientRects = vi.fn(() => [{ width: 10, height: 10 }]);
    contains = (element: ElementStub) => element === this;
    focus = vi.fn(() => {
      doc.activeElement = this;
    });
  }
  const controls: ElementStub[] = [];
  const preferred: ElementStub[] = [];
  const surface = {
    hasChildNodes: () => true,
    contains: () => false,
    querySelectorAll: vi.fn(() => controls),
  };
  const area = Object.assign(new ElementStub(), {
    dataset: { workspaceArea: "panel" },
    querySelector: () => surface,
    querySelectorAll: vi.fn((selector: string) =>
      selector.startsWith("[data-workspace-focus-default]") ? preferred : controls,
    ),
  });
  Object.assign(doc, {
    querySelectorAll: (selector: string) => (selector === "[data-workspace-area]" ? [area] : []),
  });
  vi.stubGlobal("HTMLElement", ElementStub);
  vi.stubGlobal("ShadowRoot", class {});
  vi.stubGlobal("getComputedStyle", () => ({}));
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const controller = createWorkspaceFocusController(doc as unknown as Document);
  const previous = new ElementStub();
  previous.id = "previous";
  const event = new Event("focusin");
  Object.defineProperty(event, "target", { value: previous });
  doc.dispatchEvent(event);
  return { doc, controller, previous, area, controls, preferred, surface, ElementStub };
}

it("returns to the remembered control without querying or measuring other candidates", () => {
  const { controller, previous, area, surface } = setup();
  expect(controller.focus("panel")).toBe(true);
  expect(previous.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(area.querySelectorAll).not.toHaveBeenCalled();
  expect(surface.querySelectorAll).not.toHaveBeenCalled();
  controller.dispose();
});

it("checks identity before layout and restores a remounted control ahead of defaults", () => {
  const { controller, previous, controls, preferred, ElementStub } = setup();
  previous.isConnected = false;
  const unrelated = new ElementStub();
  const restored = new ElementStub();
  restored.id = previous.id;
  controls.push(unrelated, restored);
  preferred.push(unrelated);
  expect(controller.focus("panel")).toBe(true);
  expect(restored.focus).toHaveBeenCalledOnce();
  expect(unrelated.getClientRects).not.toHaveBeenCalled();
  controller.dispose();
});

it("continues after failed focus and keeps nested defaults out of the parent F6 stop", () => {
  const { controller, previous, preferred, controls, ElementStub } = setup();
  previous.focus.mockImplementation(() => {});
  const nested = new ElementStub();
  nested.closest = () => null;
  preferred.push(nested);
  const control = new ElementStub();
  controls.push(control);
  expect(controller.focus("panel")).toBe(true);
  expect(nested.focus).toHaveBeenCalledOnce();
  expect(control.getClientRects).not.toHaveBeenCalled();
  expect(controller.move(1)).toBe(true);
  expect(control.focus).toHaveBeenCalledOnce();
  controller.dispose();
});

it("waits for a suspended panel and respects input that cancels the pending request", async () => {
  const { doc, controller, surface, previous } = setup();
  let ready = false;
  surface.hasChildNodes = () => ready;
  expect(controller.focus("panel")).toBe(false);
  let frame = () => {};
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal("window", { setTimeout });
  controller.request({ area: "panel" });
  await Promise.resolve();
  doc.dispatchEvent(new Event("keydown"));
  ready = true;
  frame();
  expect(previous.focus).not.toHaveBeenCalled();
  expect(controller.focus("panel")).toBe(true);
  controller.dispose();
});
