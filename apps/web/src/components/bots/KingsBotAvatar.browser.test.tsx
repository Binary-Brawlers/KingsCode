import { beforeAll, expect, it as test, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "../../index.css";
import { BotAvatar } from "./BotAvatar";
import { KINGSBOT } from "./botAvatar.logic";

// Without a GPU, as on CI runners, compiling the shaders takes longer than these tests wait and
// stalls every other test in the same browser.
function rendersInSoftware(): boolean {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return true;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return /swiftshader|llvmpipe|software/i.test(renderer);
}
const it = test.skipIf(rendersInSoftware());

// Windows prefers WebGPU. Test the WebGL renderer everywhere, since context loss is specific to it.
beforeAll(() => {
  Object.defineProperty(navigator, "gpu", { value: undefined, configurable: true });
});

it("keeps a live sidebar canvas across state changes and releases it for a still", async () => {
  await using screen = await render(
    <BotAvatar avatar={KINGSBOT} mood="working" dock size="md" className="size-12" />,
  );
  const canvas = () => screen.container.querySelector("canvas");
  await vi.waitFor(() => expect(canvas()?.dataset.ready).toBe("true"), { timeout: 12000 });
  const original = canvas();
  expect(original?.clientWidth).toBe(48);
  expect(screen.container.querySelector("img")?.clientWidth).toBe(0);
  await screen.rerender(
    <BotAvatar avatar={KINGSBOT} mood="paused" dock size="md" className="size-12" />,
  );
  expect(canvas()).toBe(original);
  expect(screen.container.querySelector("[data-mood=paused]")).not.toBeNull();
  await screen.rerender(<BotAvatar avatar={KINGSBOT} still />);
  expect(canvas()).toBeNull();
  expect(screen.container.querySelector("img")?.clientWidth).toBeGreaterThan(0);
});

it("releases simultaneous GPU sessions when leaving a multi-bot view", async () => {
  await using screen = await render(
    <>
      <BotAvatar avatar={KINGSBOT} size="xl" />
      <BotAvatar
        dock
        avatar={{ ...KINGSBOT, botShape: "NekoCore", finish: "RoyalGold" }}
        size="lg"
        mood="paused"
      />
    </>,
  );
  await vi.waitFor(
    () => expect(screen.container.querySelectorAll('canvas[data-ready="true"]')).toHaveLength(2),
    { timeout: 18000 },
  );
  expect(screen.container.querySelectorAll("canvas")[1]?.clientWidth).toBe(56);
  await screen.unmount();
}, 22000);

it("applies the signed catalog, clears pointer inputs and falls back on context loss", async () => {
  using listen = vi.spyOn(HTMLCanvasElement.prototype, "addEventListener");
  let current: import("@rive-app/webgl2").ViewModelInstance | null = null;
  const preview = {
    onModel: (model: typeof current) => {
      current = model;
    },
    fetchActive: true,
  };
  const getModel = () => current;
  await using screen = await render(
    <BotAvatar
      avatar={{ ...KINGSBOT, botShape: "ByteBox", finish: "PearlWhite" }}
      interactive
      preview={preview}
      size="xl"
    />,
  );
  await vi.waitFor(() => expect(getModel()).not.toBeNull(), { timeout: 15000 });
  const model = getModel()!;
  expect(model.enum("botShape")?.value).toBe("ByteBox");
  expect(model.enum("finish")?.value).toBe("PearlWhite");
  expect(model.boolean("fetchActive")?.value).toBe(true);
  for (const [key, count] of Object.entries({
    activity: 9,
    gesture: 90,
    expressionOverride: 76,
    lastInteraction: 29,
    botShape: 5,
    finish: 5,
  })) {
    expect(model.enum(key)?.values).toHaveLength(count);
  }
  const canvas = screen.container.querySelector("canvas")!;
  const nativeEvents = listen.mock.calls.flatMap(([type], index) =>
    listen.mock.contexts[index] === canvas ? [type] : [],
  );
  expect(nativeEvents).toEqual(expect.arrayContaining(["mousemove", "mousedown", "mouseup"]));
  canvas.dispatchEvent(new PointerEvent("pointerdown", { clientX: 1000, clientY: -20 }));
  expect(model.number("pointerX")?.value).toBe(1);
  expect(model.number("pointerY")?.value).toBe(-1);
  expect(model.boolean("pressed")?.value).toBe(true);
  canvas.dispatchEvent(new PointerEvent("pointercancel"));
  expect(model.boolean("pressed")?.value).toBe(false);
  expect(model.boolean("pointerInside")?.value).toBe(false);
  expect(model.number("pointerX")?.value).toBe(0);
  canvas.dispatchEvent(new Event("webglcontextlost"));
  await vi.waitFor(() => expect(getModel()).toBeNull());
  expect(screen.container.querySelector("canvas")).toBeNull();
  expect(screen.container.querySelector("img")?.clientWidth).toBeGreaterThan(0);
}, 22000);

it("shows KingsBot for the old security card, recap chip and bots without an avatar", async () => {
  await using screen = await render(
    <>
      <BotAvatar avatar={{ style: "radar", color: "#ff0000", seed: 3 }} size="lg" />
      <BotAvatar avatar={{ style: "orb", color: "#0000ff", seed: 7 }} size="xs" still />
      <BotAvatar avatar={null} still />
    </>,
  );
  await vi.waitFor(
    () => expect(screen.container.querySelector("canvas")?.dataset.ready).toBe("true"),
    { timeout: 12000 },
  );
  expect(screen.container.querySelectorAll(".bot-avatar[data-animate=false] img")).toHaveLength(2);
  expect(screen.container.querySelector(".bot-avatar-art")).toBeNull();
});

it("draws into a square buffer at sizes between half and all of a new canvas's width", async () => {
  // Display scaling lands here: a 144px pet needs 180px at 125% and 216px at 150%.
  await using screen = await render(<BotAvatar avatar={KINGSBOT} className="size-45" />);
  const canvas = () => screen.container.querySelector("canvas");
  await vi.waitFor(() => expect(canvas()?.width).toBe(180), { timeout: 12000 });
  expect(canvas()?.height).toBe(180);
});
