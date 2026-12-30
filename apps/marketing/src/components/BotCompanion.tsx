"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSiteAct } from "@/lib/bot-act";
import { botAt, steps } from "@/lib/build";
import { createRotation, dockPath, ease, flightAxis, mix } from "@/lib/companion";
import { layoutAt, momentAt, readEvening, type EveningView } from "@/lib/evening";
import { deckhandAt, readHarbour, restingAt as steadyAt, type HarbourView } from "@/lib/harbour";
import { builderAt, readIsles, type IslesView } from "@/lib/isles";
import { readKeep, rideAt, riderAt, type KeepView } from "@/lib/keep";
import { readRide, restingAt, riderAt as flyerAt, type RideView } from "@/lib/ride";
import { companionAt, journeyAt, readView, type View } from "@/lib/ridge";
import { between, dayAt, moments, streetShift } from "@/lib/street";
import { KingsBot, reactions, type Reaction, type BotState, type BotRenderStatus, type Gaze } from "./KingsBot";

// Where the bot rests in each section: its pose, and its height on the screen.
const stops = [
  ["workflows", "Building", 0.55],
  ["agents", "Handoff", 0.55],
  ["compare", "Building", 0.55],
  ["architecture", "Thinking", 0.55],
  ["computer-use", "Curious", 0.55],
  ["anywhere", "Handoff", 0.55],
  ["download", "Shipping", 0.55],
] as const;

/** The pinned stories the bot takes part in, in the order of their stops. */
const pinned = ["build", "ridge", "isles", "keep", "harbour", "ride"] as const;
function storyOf(name: (typeof pinned)[number]) {
  const track = document.querySelector<HTMLElement>(`.${name}-track`)!;
  // `soft` follows the progress a little behind; `offset` is how far the stage is from being pinned.
  return { track, stage: track.querySelector<HTMLElement>(`.${name}-stage`)!, top: 0, range: 1, bot: 150, soft: -1, offset: 0 };
}

/** The street moment the bot is working on, and whether it has reached the workshop. */
export type Place = { moment: number; landed: boolean } | null;

export function BotCompanion({ playing, active, act, onPlace, onStatus }: {
  playing: boolean;
  active: boolean;
  /** What to perform while docked or on the street. */
  act: BotState;
  onPlace: (place: Place) => void;
  onStatus: (status: BotRenderStatus) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const gaze = useRef<Gaze>(null);
  const [scene, setScene] = useState<BotState>("Greeting");
  const [hover, setHover] = useState(false);
  const [docked, setDocked] = useState(false);
  const [onSite, setOnSite] = useState<"no" | "walking" | "working">("no");
  const siteAct = useSiteAct();

  // Keep direct interactions independent of idle gestures and page controls.
  // Preserve the unused choices while docking, pausing or switching tabs.
  const [nextClick] = useState(() => createRotation<Reaction>([
    "HighFive", "TakeABow", "Surprise", "Encore", "TaDa", "MindBlown", "MicDrop",
    "Spar", "Salute", "Party", "Goof", "Shrug", "Sneeze", "Applause",
  ]));
  const [reaction, setReaction] = useState<{ name: Reaction; id: number } | null>(null);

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
      if (event.target instanceof HTMLCanvasElement && bot.contains(event.target)) return;
      const control = event.target.closest("a,button,[data-reaction]");
      if (!control || control.closest("dialog,.command,.play-toggle")) return;
      const name = control.getAttribute("data-reaction");
      if (name && Object.hasOwn(reactions, name)) return react(name as Reaction);
      if (bot.contains(control)) return react(nextClick() ?? "HighFive");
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
    const sections = stops.map(([id, pose, rest]) => ({ element: document.getElementById(id)!, pose, rest }));
    const app = document.querySelector<HTMLElement>(".window")!;
    const street = document.querySelector<HTMLElement>(".street")!;
    const streetStage = street.querySelector<HTMLElement>(".street-stage")!;
    const stories = pinned.map(storyOf);
    const [site, ridge, isles, keep, harbour, train] = stories;
    const download = document.getElementById("download")!;
    const evening = download.querySelector<HTMLElement>(".eve-track")!;
    const eveningStage = evening.querySelector<HTMLElement>(".eve-stage")!;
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
    let appRight = 0;
    let stageX = 0;
    let stageY = 0;
    let stageSize = 0;
    let eveningTop = 0;
    let eveningRange = 1;
    let eveningView: EveningView | undefined;
    let eveningBot = 150;
    let baseSize = 0;
    let stopsY: number[] = [];
    let streetTop = 0;
    let streetRange = 0;
    let cell = 2;
    let previousOffset = 0;
    let previousStreet = 0;
    // The bot drifts after the scroll, slower than the scenery, so it glides.
    let softStreet = -1;
    let drifting = false;
    let botSize = 150;
    let siteCell = 2;
    let lastSite = "no";
    let ridgeView: View | undefined;
    let islesView: IslesView | undefined;
    let keepView: KeepView | undefined;
    let harbourView: HarbourView | undefined;
    let trainView: RideView | undefined;
    // How much the bot belonged to each stop, and how far that stop was from resting, a frame ago.
    let previousOn: number[] = [];
    let previousOffsets: number[] = [];
    let lastPlace = "";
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
      appRight = app.getBoundingClientRect().right;
      stageX = bounds.left + bounds.width / 2;
      stageY = bounds.top + scroll + bounds.height / 2;
      stageSize = bounds.width;
      eveningTop = evening.getBoundingClientRect().top + scroll;
      eveningRange = Math.max(1, evening.offsetHeight - eveningStage.offsetHeight);
      eveningView = readEvening(eveningStage);
      eveningBot = parseFloat(getComputedStyle(eveningStage).getPropertyValue("--bot")) || 150;
      baseSize = bot.offsetWidth;
      streetTop = street.getBoundingClientRect().top + scroll;
      streetRange = Math.max(1, street.offsetHeight - streetStage.offsetHeight);
      const scale = getComputedStyle(streetStage);
      cell = parseFloat(scale.getPropertyValue("--c")) || 2;
      botSize = parseFloat(scale.getPropertyValue("--bot")) || 150;
      for (const story of stories) {
        story.top = story.track.getBoundingClientRect().top + scroll;
        story.range = Math.max(1, story.track.offsetHeight - story.stage.offsetHeight);
        story.bot = parseFloat(getComputedStyle(story.stage).getPropertyValue("--bot")) || 150;
      }
      siteCell = parseFloat(getComputedStyle(site.stage).getPropertyValue("--c")) || 2;
      ridgeView = readView(ridge.stage);
      islesView = readIsles(isles.stage);
      keepView = readKeep(keep.stage);
      harbourView = readHarbour(harbour.stage);
      trainView = readRide(train.stage);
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
      // Rest just inside the site's own side margin (--gutter and --page).
      const gutter = Math.max(Math.min(124, width * 0.065), (width - 1680) / 2);
      const edge = gutter + size * 0.5;
      const startY = Math.min(heroHeight * 0.88, height * 0.69);
      const heroSize = Math.min(262, width * 0.198);
      // Down along the edge of the app window, half outside it, so it never
      // hides what the agents are writing.
      const beside = Math.max(width - edge, Math.min(appRight + size * 0.1, width - size * 0.36));
      let x = mix(width * 0.915, beside, launch);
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

      // From the headline to the street, where it stands in the road beside
      // whichever workshop is awake and rides along until the street is pinned.
      const elapsed = previousTime ? Math.min(50, time - previousTime) : 16;
      const drift = (soft: number, target: number) => {
        const next = soft < 0 || !playing ? target : soft + (target - soft) * (1 - Math.exp(-elapsed / 170));
        return Math.abs(target - next) < 0.0003 ? target : next;
      };
      const streetNow = Math.max(0, Math.min(1, (scroll - streetTop) / streetRange));
      softStreet = drift(softStreet, streetNow);
      drifting = softStreet !== streetNow;
      for (const story of stories) {
        const now = Math.max(0, Math.min(1, (scroll - story.top) / story.range));
        story.soft = drift(story.soft, now);
        story.offset = scroll < story.top ? story.top - scroll : Math.min(0, story.top + story.range - scroll);
        if (story.soft !== now) drifting = true;
      }
      const day = dayAt(softStreet);
      const target = Math.round(day);
      const offset = scroll < streetTop
        ? streetTop - scroll
        : Math.min(0, streetTop + streetRange - scroll);
      // How far it has come to each stop, and how much it belongs to that one alone.
      const entered = stopsY.map((stop) => ease((height * 0.9 - (stop - scroll)) / (height * 0.72)));
      const on = entered.map((come, i) => (playing ? come * (1 - (entered[i + 1] ?? 0)) : 0));
      const leaving = entered[0];
      const onStreet = playing ? route.departure * (1 - leaving) : 0;
      const spotX = width / 2 +
        (between(day, (moment) => moments[moment].spot) + streetShift(day, width, cell)) * cell;
      x = mix(x, spotX, route.departure);
      y = mix(y, height + offset - cell * 20 - botSize * 0.43, route.departure * (1 - leaving));
      diameter = mix(diameter, botSize, route.departure);
      // It starts work once it lands.
      const landed = Math.abs(day - target) < 0.12 && Math.abs(spotX - lastX) < 24 && onStreet > 0.9;
      const place = onStreet > 0.5 ? target + (landed ? "!" : "") : "";
      if (place !== lastPlace) {
        lastPlace = place;
        onPlace(place ? { moment: target, landed } : null);
      }
      let rest = 0.55;
      // On to the building site, where it stands on the grass beside the tower.
      const stand = botAt(site.soft * steps.length);
      const siteX = width / 2 + stand.spot * siteCell;
      // Then along the ridge, beside the lantern that carries the conversation.
      const journey = journeyAt(ridge.soft);
      const guide = companionAt(journey, ridgeView!, ridge.bot);
      // Beside the headline while the bridges are built, then over the one you keep.
      const { kept } = isles.stage.dataset;
      const builder = builderAt(islesView!, kept === undefined ? undefined : Number(kept), isles.bot);
      // And down through the castle in its lift.
      const ride = rideAt(keep.soft);
      const rider = riderAt(ride, keepView!);
      // Beside the sail in the harbour, and alongside the train, carrying messages home.
      const { held } = harbour.stage.dataset;
      const moored = held === undefined ? harbour.soft : Number(held);
      const deckhand = deckhandAt(moored, harbourView!, harbour.bot);
      const flyer = flyerAt(train.soft, trainView!);
      // Last, onto the landing platform, which rides up with the footer.
      const into = scroll - eveningTop;
      const platform = layoutAt(momentAt(into / eveningRange, 0, true), eveningRange - into, eveningView!);
      const spots = [{ x: siteX, y: height - siteCell * 24 - site.bot * 0.43 }, guide, builder, rider, deckhand, flyer, platform.bot];
      const offsets = [...stories.map(({ offset }) => offset), Math.max(0, -into) + platform.ground - platform.rest];
      const sizes = [...stories.map(({ bot }) => bot), eveningBot];

      // Cross in the whitespace between chapters, tracing an arc above the next title.
      for (let i = 0; i < sections.length; i++) {
        const gapY = stopsY[i] - scroll;
        const progress = entered[i];
        if (!progress) break;
        const arc = Math.sin(progress * Math.PI);
        x = mix(x, spots[i].x, progress);
        y = mix(y, spots[i].y + offsets[i], progress);
        // The building site begins where the street ends, so there is no gap to arc through.
        if (i) y = mix(y, gapY - 20 * arc, arc);
        diameter = mix(diameter, sizes[i], progress);
        diameter += arc * size * 0.14;
        rest = mix(rest, sections[i].rest, progress);
        if (progress >= 0.5) pose = sections[i].pose;
      }

      y += (rest - 0.55) * height;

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
      // Unhurried beside the street and the tower, brisker between sections.
      const pace = mix(Math.min(1650, width * 1.25), Math.max(520, width * 0.5), Math.max(onStreet, ...on));
      const nextX = horizontal(x, dt, pace, instant);
      // Carry the docked bot with its stage during ordinary scrolling. The
      // spring handles local flight and any excess from a large scroll jump.
      const scrollStep = Math.max(-height * 0.04, Math.min(height * 0.04, scroll - previousScroll));
      const step = (now: number, before = now) => Math.max(-height * 0.04, Math.min(height * 0.04, now - before));
      const stageShift = -scrollStep * Math.min(previousLock, lock) + step(offset, previousOffset) * Math.min(previousStreet, onStreet) +
        offsets.reduce((sum, now, i) => sum + step(now, previousOffsets[i]) * Math.min(previousOn[i] ?? 0, on[i]), 0);
      const nextY = vertical(y, dt, height * 1.35, instant, stageShift);
      const nextSize = resize(diameter, dt, Math.max(420, stageSize * 1.9), instant);
      const arrived = Math.hypot(nextX - x, nextY - y, nextSize - diameter) < 2;
      if (playing && arrived && scroll <= 1) {
        awayFromHero = false;
        pose = "Greeting";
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
      previousOffset = offset;
      previousStreet = onStreet;
      previousOn = on;
      previousOffsets = offsets;
      lastX = x;
      const tilt = (bank + 5 * (1 - 2 * x / width)) * (1 - lock) * (1 - Math.max(onStreet, ...on) * 0.6);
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
      const inDemo = lock > (wasDocked ? 0.7 : 0.85) || onStreet > 0.5 || on.some((share) => share > 0.5);
      const settled = Math.abs(journey - Math.round(journey)) < 0.14;
      const level = Math.abs(ride - Math.round(ride)) < 0.14 && ride > -0.2;
      // It starts to work once it has arrived where the story wants it.
      const near = (spot: { x: number }) => Math.abs(spot.x - x) < 24;
      const resting = [stand.resting && near(spots[0]), settled, near(builder), level, held !== undefined || steadyAt(moored), restingAt(train.soft), near(platform.bot)];
      const stop = on.findIndex((share) => share > 0.5);
      const siteState = stop < 0 ? "no" : on[stop] > 0.9 && resting[stop] ? "working" : "walking";
      if (siteState !== lastSite) setOnSite(lastSite = siteState);
      if (inDemo !== wasDocked) setDocked(inDemo);
      if (pose !== lastPose) setScene(pose);
      wasDocked = inDemo;
      lastPose = pose;
      if (moving || looking || drifting) schedule();
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(draw);
    }
    // A press can bring up new buttons underneath it.
    function recheck() {
      checkControls = true;
      schedule();
    }
    const observer = new ResizeObserver(measure);
    for (const element of [hero, stage, street, ...stories.map(({ track }) => track), evening, ...sections.map(s => s.element), document.body]) {
      observer.observe(element);
    }
    measure();
    // Keeping a bridge calls the bot over to it.
    const choices = new MutationObserver(schedule);
    choices.observe(isles.stage, { attributeFilter: ["data-kept"] });
    // Stopping or restarting the harbour moves the ship at once, and the bot with it.
    choices.observe(harbour.stage, { attributeFilter: ["data-held"] });
    window.addEventListener("pointermove", track, { passive: true });
    document.addEventListener("pointerleave", release);
    window.addEventListener("blur", release);
    app.addEventListener("click", recheck);
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      choices.disconnect();
      window.removeEventListener("pointermove", track);
      document.removeEventListener("pointerleave", release);
      window.removeEventListener("blur", release);
      app.removeEventListener("click", recheck);
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measure);
      stage.style.removeProperty("--arrival");
      onPlace(null);
    };
  }, [playing, onPlace]);

  const state = onSite !== "no" && playing
    ? (onSite === "working" ? siteAct : "Travelling")
    : !playing || docked ? act : scene;
  return (
    <div className="bot-companion" ref={ref} inert={!playing} data-playing={playing && active}
      data-state={state} data-docked={docked} data-hovered={hover}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setHover(true)} onBlur={() => setHover(false)}>
      <a href="#bots" onClick={(event) => {
        // Leave taps to the character. Keyboard activation and the hint still open the tour.
        if (docked || event.target instanceof HTMLCanvasElement) event.preventDefault();
      }} aria-label="Meet the bots">
        <span className="companion-avatar">
          <KingsBot companion onStatus={onStatus} hovered={hover} gaze={gaze} reaction={reaction} state={state} playing={playing && active} visible={active} />
        </span>
        <span className="companion-hint" aria-hidden="true">Meet the bots</span>
      </a>
    </div>
  );
}
