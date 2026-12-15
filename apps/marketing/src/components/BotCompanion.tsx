"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRotation, dockPath, ease, flightAxis, mix } from "@/lib/companion";
import { KingsBot, reactions, type Reaction, type BotState, type BotRenderStatus, type Gaze } from "./KingsBot";

const stops = [
  ["workflows", "Building"],
  ["agents", "Handoff"],
  ["architecture", "Thinking"],
  ["download", "Shipping"],
] as const;

export function BotCompanion({ playing, active, job, expression, override, onStatus }: {
  playing: boolean;
  active: boolean;
  job: number;
  expression: BotState;
  override: number;
  onStatus: (status: BotRenderStatus) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const gaze = useRef<Gaze>(null);
  const [scene, setScene] = useState<BotState>("Greeting");
  const [hover, setHover] = useState(false);
  const [docked, setDocked] = useState(false);

  // Keep direct interactions independent of idle gestures and page controls.
  // Preserve the unused choices while docking, pausing or switching tabs.
  const [nextClick] = useState(() => createRotation<Reaction>([
    "HighFive", "TakeABow", "Surprise", "Encore", "TaDa", "MindBlown", "MicDrop",
    "Spar", "Salute", "Party", "Goof", "Shrug", "Sneeze", "Applause",
  ]));
  const [reaction, setReaction] = useState<{ name: Reaction; id: number } | null>(null);

  // An explicit expression choice wins over a reaction still playing out.
  const lastOverride = useRef(override);
  useEffect(() => {
    if (lastOverride.current === override) return;
    lastOverride.current = override;
    setReaction(null);
  }, [override]);

  useEffect(() => {
    if (!active || !playing) return;
    const bot = ref.current!;
    let reset: number;
    let sequence = 0;

    function react(name: Reaction) {
      window.clearTimeout(reset);
      setReaction({ name, id: ++sequence });
      reset = window.setTimeout(() => setReaction(null), 2100);
    }

    function respond(event: Event) {
      if (!(event.target instanceof Element)) return;
      const control = event.target.closest("a,button,[data-reaction]");
      if (!control || control.closest("dialog,.command,.play-toggle")) return;
      const name = control.getAttribute("data-reaction");
      if (name && Object.hasOwn(reactions, name)) return react(name as Reaction);
      if (bot.contains(control)) return react(nextClick() ?? "HighFive");
      if (control.closest(".agent-options")) return react(sequence % 2 ? "Send" : "Relay");
      if (control.closest(".platforms")) return react(sequence % 2 ? "Search" : "Platform");
      if (control.closest(".tracks")) return react("Inspect");
      if (control.matches('[href="#download"],#download a.button')) return react("Download");
      if (control.matches('[href="#architecture"]')) return react("Idea");
      if (control.matches('[href="#agents"]')) return react("Relay");
      if (control.matches('[href="#interface"]')) return react("Inspect");
      if (control.matches('[href="#workflows"]')) return react("Branch");
      if (control.matches('[href="#bots"]')) return react("Applause");
      if (control.matches('a[href^="https://github.com"]')) react("Applause");
    }
    const celebrate = () => react("Copied");
    // Sections can cue a reaction directly, e.g. when a scroll story changes chapter.
    function cue(event: Event) {
      const name = (event as CustomEvent<string>).detail;
      if (Object.hasOwn(reactions, name)) react(name as Reaction);
    }
    document.addEventListener("click", respond, true);
    document.addEventListener("command-copied", celebrate);
    document.addEventListener("bot-reaction", cue);
    return () => {
      document.removeEventListener("click", respond, true);
      document.removeEventListener("command-copied", celebrate);
      document.removeEventListener("bot-reaction", cue);
      window.clearTimeout(reset);
      setReaction(null);
    };
  }, [active, playing, nextClick]);

  useLayoutEffect(() => {
    const bot = ref.current!;
    const stage = document.querySelector<HTMLElement>(".main-bot")!;
    const hero = document.querySelector<HTMLElement>(".hero-intro")!;
    const sections = stops.map(([id, pose]) => ({ element: document.getElementById(id)!, pose }));
    const download = document.getElementById("download")!;
    const footer = document.querySelector("footer")!;
    let frame = 0;
    let lastX = 0;
    const horizontal = flightAxis();
    const vertical = flightAxis();
    const resize = flightAxis();
    const entrance = flightAxis();
    let cursor: PointerEvent | undefined;
    let eyeX = 0;
    let eyeY = 0;
    let eyeTime = 0;
    function track(event: PointerEvent) {
      if (!playing || event.pointerType === "touch") return;
      cursor = event;
      schedule();
    }
    function release() {
      cursor = undefined;
      schedule();
    }
    let bank = 0;
    let previousTime = 0;
    let previousScroll = 0;
    let previousLock = 0;
    let width = 0;
    let height = 0;
    let heroHeight = 0;
    let stageX = 0;
    let stageY = 0;
    let stageSize = 0;
    let footerTop = 0;
    let footerHeight = 0;
    let landscapeHeight = 0;
    let baseSize = 0;
    let stopsY: number[] = [];
    let moving = false;
    let awayFromHero = false;
    let checkControls = true;
    let lastPose: BotState | undefined;
    let wasDocked: boolean | undefined;

    // Measure in document coordinates only when layout changes. The animation
    // loop needs just scrollY, even while the page is moving under the guide.
    function measure() {
      checkControls = true;
      const scroll = window.scrollY;
      const bounds = stage.getBoundingClientRect();
      width = document.documentElement.clientWidth;
      height = window.innerHeight;
      heroHeight = hero.offsetHeight;
      stageX = bounds.left + bounds.width / 2;
      stageY = bounds.top + scroll + bounds.height / 2;
      stageSize = bounds.width;
      footerTop = footer.getBoundingClientRect().top + scroll;
      footerHeight = footer.offsetHeight;
      landscapeHeight = parseFloat(getComputedStyle(download).paddingBottom);
      baseSize = bot.offsetWidth;
      stopsY = sections.map(({ element }) => element.getBoundingClientRect().top + scroll + 22);
      schedule();
    }

    function draw(time: number) {
      frame = 0;
      const scroll = window.scrollY;
      const center = stageY - scroll;

      const launch = ease(scroll / Math.min(height * 0.62, 440));
      // In-flight size between sections; the gutters beside the pinned
      // stories leave room for this up to ~1920px wide.
      const size = Math.min(240, Math.max(96, width * 0.15));
      const edge = Math.max(size * 0.55, (width - 1120) * 0.32);
      const startY = Math.min(heroHeight * 0.88, height * 0.69);
      const heroSize = Math.min(262, width * 0.198);
      let x = mix(width * 0.915, width - edge, launch);
      let y = mix(startY, height * 0.55, launch) - Math.sin(launch * Math.PI) * 48;
      let diameter = mix(heroSize, size, launch);
      // Rearm only after taking off, so small scroll corrections at the top
      // cannot replay the hello wave.
      if (launch >= 0.45) awayFromHero = true;
      let pose: BotState = awayFromHero ? "Reviewing" : "Greeting";

      const route = dockPath(center, height, y);
      const lock = playing ? route.lock : 1;
      // Join the first crossing directly to the dock. Blending the right
      // margin back in on departure would briefly reverse the flight.
      x = mix(x, stageX, route.approach);
      y = route.y;
      diameter = mix(diameter, stageSize, lock);
      x = mix(x, edge, route.departure);
      if (route.departure >= 0.5) pose = sections[0].pose;

      // Cross in the whitespace between chapters, tracing an arc above the next title.
      for (let i = 1; i < sections.length; i++) {
        const gapY = stopsY[i] - scroll;
        const progress = ease((height * 0.9 - gapY) / (height * 0.72));
        if (!progress) break;
        const arc = Math.sin(progress * Math.PI);
        x = mix(x, i % 2 ? width - edge : edge, progress);
        y = mix(y, gapY - 20 * arc, arc);
        diameter += arc * size * 0.14;
        if (progress >= 0.5) pose = sections[i].pose;
      }

      // Land halfway between the installer and footer. On short screens,
      // settle early enough to scroll away with the landscape.
      const footerY = footerTop - scroll;
      const approach = Math.min(footerHeight, Math.max(1, height - landscapeHeight - 80));
      // The scroll range is rounded to pixels, while footerY can be fractional.
      const finish = ease((height - footerY) / Math.max(1, approach - 1));
      x = mix(x, width * 0.5, finish);
      // Lift clear of the valley on the return trip. The artboard includes
      // transparent margins above the crown and below the thrusters.
      const landingY = Math.min(footerY, height - approach) - landscapeHeight * 0.48;
      y = mix(y, landingY, finish) - Math.sin(Math.PI * finish) * landscapeHeight * 0.32;
      diameter = mix(diameter, landscapeHeight * 1.24, finish);
      if (!playing) {
        // Keep the same live canvas docked in the demo when paused.
        x = stageX;
        y = center;
        diameter = stageSize;
      }

      const dt = moving ? Math.max(1, Math.min(32, time - previousTime)) : 16;
      const instant = !previousTime || !playing;
      // A wheel jump during the peek should ease the entrance offset away
      // at the same rate as the rest of the flight.
      const gap = height - startY;
      const floor = entrance(gap * (1 - launch), dt, height * 1.35, instant);
      bot.style.setProperty("--floor", floor + "px");
      bot.style.setProperty("--peek-size", heroSize * floor / gap + "px");
      const nextX = horizontal(x, dt, Math.min(1650, width * 1.25), instant);
      // Carry the docked bot with its stage during ordinary scrolling. The
      // spring handles local flight and any excess from a large scroll jump.
      const scrollStep = Math.max(-height * 0.04, Math.min(height * 0.04, scroll - previousScroll));
      const stageShift = -scrollStep * Math.min(previousLock, lock);
      const nextY = vertical(y, dt, height * 1.35, instant, stageShift);
      const nextSize = resize(diameter, dt, Math.max(420, stageSize * 1.9), instant);
      const arrived = Math.hypot(nextX - x, nextY - y, nextSize - diameter) < 2;
      if (playing && arrived && scroll <= 1) {
        awayFromHero = false;
        pose = "Greeting";
      } else if (playing && arrived && finish === 1) {
        pose = "Goodbye";
      }
      const settling = nextX !== x || nextY !== y || nextSize !== diameter ||
        floor !== gap * (1 - launch);
      x = nextX;
      y = nextY;
      diameter = nextSize;

      // Track relative to the moving face even if the mouse stays still.
      const dx = cursor ? cursor.clientX - x : 0;
      const dy = cursor ? cursor.clientY - y + diameter * 0.1 : 0;
      const radius = Math.hypot(dx, dy, diameter * 0.8);
      const response = 1 - Math.exp(-Math.min(32, time - eyeTime) / 48);
      eyeTime = time;
      eyeX = mix(eyeX, dx / radius, response);
      eyeY = mix(eyeY, dy / radius, response);
      const looking = Math.hypot(dx / radius - eyeX, dy / radius - eyeY) > 0.003;
      gaze.current?.(eyeX, eyeY, !!cursor);
      const speed = previousTime ? (x - lastX) / dt : 0;
      bank = mix(bank, 15 * Math.tanh(speed * 0.7), 1 - Math.exp(-dt / 70));
      previousTime = time;
      previousScroll = scroll;
      previousLock = lock;
      lastX = x;
      const tilt = (bank + 5 * (1 - 2 * x / width) * (1 - finish)) * (1 - lock);
      const scale = diameter / baseSize;
      moving = playing && (settling || Math.abs(bank) > 0.05);
      // Hit-testing every frame forces synchronous browser layout. Keep the
      // route click-through in flight, then check for controls once at rest.
      if (moving) {
        checkControls = true;
        if (bot.dataset.over !== "control") bot.dataset.over = "control";
      } else if (checkControls) {
        checkControls = false;
        // The bot's center can sit just past a control it still covers, so
        // sample across its box instead of trusting the single center point.
        const radius = diameter * 0.42;
        const samples = [
          [x, y],
          [x - radius, y],
          [x + radius, y],
          [x, y - radius],
          [x, y + radius],
        ];
        const over = samples.some(([sx, sy]) =>
          document.elementsFromPoint(sx, sy).some(
            (el) => !bot.contains(el) && el.closest("button,a,input"),
          ),
        );
        bot.dataset.over = over ? "control" : "";
      }
      const side = x < width / 2 ? "left" : "right";
      if (bot.dataset.side !== side) bot.dataset.side = side;
      bot.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%) scale(${scale})`;
      bot.style.setProperty("--bank", playing ? `${tilt}deg` : "0deg");
      bot.style.setProperty("--inverse", String(1 / scale));
      stage.style.setProperty("--arrival", String(lock));
      const inDemo = lock > (wasDocked ? 0.7 : 0.85);
      if (inDemo !== wasDocked) setDocked(inDemo);
      if (pose !== lastPose) setScene(pose);
      wasDocked = inDemo;
      lastPose = pose;
      if (moving || looking) schedule();
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(draw);
    }
    const observer = new ResizeObserver(measure);
    for (const element of [hero, stage, footer, ...sections.map(s => s.element), document.body]) {
      observer.observe(element);
    }
    measure();
    window.addEventListener("pointermove", track, { passive: true });
    document.addEventListener("pointerleave", release);
    window.addEventListener("blur", release);
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("pointermove", track);
      document.removeEventListener("pointerleave", release);
      window.removeEventListener("blur", release);
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measure);
      stage.style.removeProperty("--arrival");
    };
  }, [playing]);

  const state = !playing || docked ? expression : scene;
  return (
    <div className="bot-companion" ref={ref} inert={!playing} data-playing={playing && active}
      data-state={state} data-docked={docked} data-hovered={hover}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setHover(true)} onBlur={() => setHover(false)}>
      <a href="#bots" onClick={(event) => { if (docked) event.preventDefault(); }} aria-label="Meet the bots">
        <span className="companion-avatar">
          <KingsBot companion onStatus={onStatus} hovered={hover} gaze={gaze} reaction={reaction} index={job} state={state} playing={playing && active} visible={active} />
        </span>
        <span className="companion-hint" aria-hidden="true">Meet the bots</span>
      </a>
    </div>
  );
}
