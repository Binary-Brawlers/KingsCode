import { createElement, type PointerEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useResizeDrag } from "../hooks/useResizeDrag";
import {
  beginPanelResizeDrag,
  isPanelResizeDragging,
  subscribePanelResizeDrag,
} from "./panelResizeDragState";

const heard: boolean[] = [];
let unsubscribe = () => {};
beforeEach(() => {
  heard.length = 0;
  unsubscribe = subscribePanelResizeDrag((dragging) => heard.push(dragging));
});
afterEach(() => {
  unsubscribe();
  vi.unstubAllGlobals();
});

it("reports overlapping drags as one, however often each is released", () => {
  const releaseFirst = beginPanelResizeDrag();
  const releaseSecond = beginPanelResizeDrag();
  releaseFirst();
  releaseFirst();
  expect(isPanelResizeDragging()).toBe(true);
  expect(heard).toEqual([true]);
  releaseSecond();
  expect(isPanelResizeDragging()).toBe(false);
  expect(heard).toEqual([true, false]);

  unsubscribe();
  beginPanelResizeDrag()();
  expect(heard).toEqual([true, false]);
});

type Drag = ReturnType<typeof useResizeDrag<HTMLElement>>;

function startDrag() {
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { body: { style: { removeProperty: () => {} } } });
  let drag!: Drag;
  const finish = vi.fn();
  function Handle() {
    drag = useResizeDrag<HTMLElement>(() => ({
      width: 200,
      edge: "right",
      bounds: { min: 100, max: 300 },
      resize: (width) => width,
      cancelOnInterrupt: true,
      finish,
    }));
    return null;
  }
  renderToStaticMarkup(createElement(Handle));
  const target = {
    setPointerCapture: () => {},
    hasPointerCapture: () => true,
    // Browsers report the lost capture while it is being released.
    releasePointerCapture: () => drag.onLostPointerCapture(pointer(0)),
  };
  const pointer = (clientX: number) =>
    ({
      button: 0,
      pointerId: 1,
      clientX,
      currentTarget: target,
      preventDefault: () => {},
      stopPropagation: () => {},
    }) as unknown as PointerEvent<HTMLElement>;
  const unmount = drag.ref(target as unknown as HTMLElement);
  drag.onPointerDown(pointer(0));
  return { drag, finish, page, pointer, unmount };
}

it.each<[string, boolean, (started: ReturnType<typeof startDrag>) => void]>([
  ["release", true, ({ drag, pointer }) => drag.onPointerUp(pointer(20))],
  ["pointer cancel", false, ({ drag, pointer }) => drag.onPointerCancel(pointer(20))],
  ["cancel", false, ({ drag }) => drag.cancel()],
  ["window blur", false, ({ page }) => page.dispatchEvent(new Event("blur"))],
  ["unmount", false, ({ unmount }) => unmount?.()],
])("ends the shared drag exactly once on %s", (_name, commits, end) => {
  const started = startDrag();
  expect(heard).toEqual([true]);
  end(started);
  end(started);
  started.unmount?.();
  expect(heard).toEqual([true, false]);
  expect(isPanelResizeDragging()).toBe(false);
  expect(started.finish).toHaveBeenCalledTimes(commits ? 1 : 0);
  if (commits) expect(started.finish).toHaveBeenCalledWith(220, true);
});
