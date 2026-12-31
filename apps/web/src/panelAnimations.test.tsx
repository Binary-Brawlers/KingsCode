import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { usePanelNavigationSuppression, usePanelPresence } from "./panelAnimations";

const motion = vi.hoisted(() => ({ duration: 0, reduced: false }));
vi.mock("./hooks/useSettings", () => ({ useClientSettings: () => motion.duration }));
vi.mock("./hooks/useMediaQuery", () => ({ useMediaQuery: () => motion.reduced }));

let root: Root;
const requestFrame = vi.fn((callback: FrameRequestCallback) =>
  window.setTimeout(() => callback(0), 16),
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    HTMLIFrameElement: class {},
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: clearTimeout,
    setTimeout,
    clearTimeout,
  });
  root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 11,
      ownerDocument: new EventTarget(),
    }) as DocumentFragment,
  );
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

it("only schedules navigation frames while motion is enabled and cancels on a settings change", () => {
  let suppressed: boolean | undefined;
  function Probe({ route }: { route: string }) {
    suppressed = usePanelNavigationSuppression(route);
    return null;
  }
  const navigate = (route: string) => act(() => root.render(<Probe route={route} />));
  navigate("a");
  navigate("b");
  motion.duration = 150;
  motion.reduced = true;
  navigate("c");
  expect(requestFrame).not.toHaveBeenCalled();
  motion.reduced = false;
  navigate("d");
  expect(suppressed).toBe(true);
  advance(16);
  expect(suppressed).toBe(true);
  advance(16);
  expect(suppressed).toBe(false);
  navigate("e");
  motion.duration = 0;
  navigate("f");
  advance(32);
  expect(requestFrame).toHaveBeenCalledTimes(3);
  expect(suppressed).toBe(false);
});

it("avoids inactive rerenders, retains animated exits and never reuses a closed or foreign scope", () => {
  const render = vi.fn();
  function Probe(props: { open: boolean; scope: string; animated: boolean; duration: number }) {
    render(usePanelPresence(props.open, props.scope, props.animated, props.scope, props.duration));
    return null;
  }
  const show = (open: boolean, scope: string, animated = true, duration = 150) => {
    act(() => root.render(<Probe {...{ open, scope, animated, duration }} />));
    return render.mock.lastCall?.[0];
  };
  const absent = { present: false, value: null };
  expect(show(true, "a", false)).toEqual({ present: true, value: "a" });
  expect(show(true, "b", true, 0)).toEqual({ present: true, value: "b" });
  expect(show(false, "b", false)).toEqual(absent);
  expect(render).toHaveBeenCalledTimes(3);
  expect(show(false, "b")).toEqual(absent);
  show(true, "b");
  expect(show(false, "b")).toEqual({ present: true, value: "b" });
  advance(149);
  expect(render).toHaveBeenLastCalledWith({ present: true, value: "b" });
  advance(1);
  expect(render).toHaveBeenLastCalledWith(absent);
  show(true, "b");
  show(false, "b");
  show(true, "b");
  advance(150);
  expect(render).toHaveBeenLastCalledWith({ present: true, value: "b" });
  expect(show(false, "c")).toEqual(absent);
  expect(show(false, "b")).toEqual(absent);
  show(true, "a");
  expect(show(false, "a", false)).toEqual(absent);
  expect(show(false, "a")).toEqual(absent);
});
