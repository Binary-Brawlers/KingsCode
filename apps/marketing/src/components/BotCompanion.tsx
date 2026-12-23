"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSiteAct } from "@/lib/bot-act";
import { botAt, steps } from "@/lib/build";
import { createRotation, dockPath, ease, flightAxis, mix } from "@/lib/companion";
import { layoutAt, momentAt, readEvening, type EveningView } from "@/lib/evening";
import { readKeep, rideAt, riderAt, type KeepView } from "@/lib/keep";
import { readRide, restingAt, riderAt as flyerAt, type RideView } from "@/lib/ride";
import { companionAt, journeyAt, readView, type View } from "@/lib/ridge";
import { between, dayAt, moments, streetShift } from "@/lib/street";
import {
  KingsBot,
  reactions,
  type Reaction,
  type BotState,
  type BotRenderStatus,
  type Gaze,
} from "./KingsBot";

// Where the bot rests in each section: its pose, and its height on the screen.
const stops = [
  ["workflows", "Building", 0.55],
  ["agents", "Handoff", 0.55],
  ["architecture", "Thinking", 0.55],
  ["anywhere", "Handoff", 0.55],
  ["download", "Shipping", 0.55],
] as const;

/** The street moment the bot is working on, and whether it has reached the workshop. */
export type Place = { moment: number; landed: boolean } | null;

export function BotCompanion({
  playing,
  active,
  act,
  onPlace,
  onStatus,
}: {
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
  const [nextClick] = useState(() =>
    createRotation<Reaction>([
      "HighFive",
      "TakeABow",
      "Surprise",
      "Encore",
      "TaDa",
      "MindBlown",
      "MicDrop",
      "Spar",
      "Salute",
      "Party",
      "Goof",
      "Shrug",
      "Sneeze",
      "Applause",
    ]),
  );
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
    const sections = stops.map(([id, pose, rest]) => ({
      element: document.getElementById(id)!,
      pose,
      rest,
    }));
    const app = document.querySelector<HTMLElement>(".window")!;
    const street = document.querySelector<HTMLElement>(".street")!;
    const streetStage = street.querySelector<HTMLElement>(".street-stage")!;
    const site = document.querySelector<HTMLElement>(".build-track")!;
    const siteStage = site.querySelector<HTMLElement>(".build-stage")!;
    const ridge = document.querySelector<HTMLElement>(".ridge-track")!;
    const ridgeStage = ridge.querySelector<HTMLElement>(".ridge-stage")!;
    const keep = document.querySelector<HTMLElement>(".keep-track")!;
    const keepStage = keep.querySelector<HTMLElement>(".keep-stage")!;
    const download = document.getElementById("download")!;
    const train = document.querySelector<HTMLElement>(".ride-track")!;
    const trainStage = train.querySelector<HTMLElement>(".ride-stage")!;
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
    let trainTop = 0;
    let trainRange = 1;
    let trainView: RideView | undefined;
    let trainBot = 150;
    let softTrain = -1;
    let previousTrain = 0;
    let previousTrainOffset = 0;
    let eveningTop = 0;
    let eveningRange = 1;
    let eveningView: EveningView | undefined;
    let eveningBot = 150;
    let previousEvening = 0;
    let previousEveningOffset = 0;
    let baseSize = 0;
    let stopsY: number[] = [];
    let streetTop = 0;
    let streetRange = 0;
    let cell = 2;
    let previousOffset = 0;
    let previousStreet = 0;
    // The bot drifts after the scroll, slower than the scenery, so it glides.
    let softStreet = -1;
    let softSite = -1;
    let drifting = false;
    let botSize = 150;
    let siteTop = 0;
    let siteRange = 0;
    let siteCell = 2;
    let siteBot = 150;
    let previousSite = 0;
    let previousSiteOffset = 0;
    let lastSite = "no";
    let ridgeTop = 0;
    let ridgeRange = 1;
    let ridgeView: View | undefined;
    let ridgeBot = 150;
    let softRidge = -1;
    let previousRidge = 0;
    let previousRidgeOffset = 0;
    let keepTop = 0;
    let keepRange = 1;
    let keepView: KeepView | undefined;
    let keepBot = 150;
    let softKeep = -1;
    let previousKeep = 0;
    let previousKeepOffset = 0;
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
      trainTop = train.getBoundingClientRect().top + scroll;
      trainRange = Math.max(1, train.offsetHeight - trainStage.offsetHeight);
      trainView = readRide(trainStage);
      trainBot = parseFloat(getComputedStyle(trainStage).getPropertyValue("--bot")) || 150;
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
      siteTop = site.getBoundingClientRect().top + scroll;
      siteRange = Math.max(1, site.offsetHeight - siteStage.offsetHeight);
      const siteScale = getComputedStyle(siteStage);
      siteCell = parseFloat(siteScale.getPropertyValue("--c")) || 2;
      siteBot = parseFloat(siteScale.getPropertyValue("--bot")) || 150;
      ridgeTop = ridge.getBoundingClientRect().top + scroll;
      ridgeRange = Math.max(1, ridge.offsetHeight - ridgeStage.offsetHeight);
      ridgeView = readView(ridgeStage);
      ridgeBot = parseFloat(getComputedStyle(ridgeStage).getPropertyValue("--bot")) || 150;
      keepTop = keep.getBoundingClientRect().top + scroll;
      keepRange = Math.max(1, keep.offsetHeight - keepStage.offsetHeight);
      keepView = readKeep(keepStage);
      keepBot = parseFloat(getComputedStyle(keepStage).getPropertyValue("--bot")) || 150;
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
        const next =
          soft < 0 || !playing ? target : soft + (target - soft) * (1 - Math.exp(-elapsed / 170));
        return Math.abs(target - next) < 0.0003 ? target : next;
      };
      const streetNow = Math.max(0, Math.min(1, (scroll - streetTop) / streetRange));
      const siteNow = Math.max(0, Math.min(1, (scroll - siteTop) / siteRange));
      softStreet = drift(softStreet, streetNow);
      softSite = drift(softSite, siteNow);
      const ridgeNow = Math.max(0, Math.min(1, (scroll - ridgeTop) / ridgeRange));
      softRidge = drift(softRidge, ridgeNow);
      const keepNow = Math.max(0, Math.min(1, (scroll - keepTop) / keepRange));
      softKeep = drift(softKeep, keepNow);
      const trainNow = Math.max(0, Math.min(1, (scroll - trainTop) / trainRange));
      softTrain = drift(softTrain, trainNow);
      drifting =
        softStreet !== streetNow ||
        softSite !== siteNow ||
        softRidge !== ridgeNow ||
        softKeep !== keepNow ||
        softTrain !== trainNow;
      const day = dayAt(softStreet);
      const target = Math.round(day);
      const offset =
        scroll < streetTop ? streetTop - scroll : Math.min(0, streetTop + streetRange - scroll);
      const leaving = ease((height * 0.9 - (stopsY[0] - scroll)) / (height * 0.72));
      const onStreet = playing ? route.departure * (1 - leaving) : 0;
      const spotX =
        width / 2 +
        (between(day, (moment) => moments[moment].spot) + streetShift(day, width, cell)) * cell;
      x = mix(x, spotX, route.departure);
      y = mix(y, height + offset - cell * 20 - botSize * 0.43, route.departure * (1 - leaving));
      diameter = mix(diameter, botSize, route.departure);
      // It starts work once it lands.
      const landed =
        Math.abs(day - target) < 0.12 && Math.abs(spotX - lastX) < 24 && onStreet > 0.9;
      const place = onStreet > 0.5 ? target + (landed ? "!" : "") : "";
      if (place !== lastPlace) {
        lastPlace = place;
        onPlace(place ? { moment: target, landed } : null);
      }
      let rest = 0.55;
      // On to the building site, where it stands on the grass beside the tower.
      const built = softSite * steps.length;
      const stand = botAt(built);
      const siteOffset =
        scroll < siteTop ? siteTop - scroll : Math.min(0, siteTop + siteRange - scroll);
      const siteX = width / 2 + stand.spot * siteCell;
      const siteY = height + siteOffset - siteCell * 24 - siteBot * 0.43;
      const ahead =
        sections.length > 1 ? ease((height * 0.9 - (stopsY[1] - scroll)) / (height * 0.72)) : 0;
      const atSite = playing ? leaving * (1 - ahead) : 0;
      // Then along the ridge, beside the lantern that carries the conversation.
      const beyond =
        sections.length > 2 ? ease((height * 0.9 - (stopsY[2] - scroll)) / (height * 0.72)) : 0;
      const onRidge = playing ? ahead * (1 - beyond) : 0;
      const ridgeOffset =
        scroll < ridgeTop ? ridgeTop - scroll : Math.min(0, ridgeTop + ridgeRange - scroll);
      const journey = journeyAt(softRidge);
      const guide = companionAt(journey, ridgeView!, ridgeBot);
      const ridgeY = guide.y + ridgeOffset;
      // And down through the castle in its lift.
      const past =
        sections.length > 3 ? ease((height * 0.9 - (stopsY[3] - scroll)) / (height * 0.72)) : 0;
      const onKeep = playing ? beyond * (1 - past) : 0;
      const keepOffset =
        scroll < keepTop ? keepTop - scroll : Math.min(0, keepTop + keepRange - scroll);
      const ride = rideAt(softKeep);
      const rider = riderAt(ride, keepView!);
      const keepY = rider.y + keepOffset;
      // Last, onto the landing platform, which rides up with the footer.
      const last =
        sections.length > 4 ? ease((height * 0.9 - (stopsY[4] - scroll)) / (height * 0.72)) : 0;
      const onEvening = playing ? last : 0;
      // Alongside the train before that, carrying messages home.
      const onTrain = playing ? past * (1 - last) : 0;
      const trainOffset =
        scroll < trainTop ? trainTop - scroll : Math.min(0, trainTop + trainRange - scroll);
      const flyer = flyerAt(softTrain, trainView!);
      const into = scroll - eveningTop;
      const platform = layoutAt(
        momentAt(into / eveningRange, 0, true),
        eveningRange - into,
        eveningView!,
      );
      const eveningOffset = Math.max(0, -into) + platform.ground - platform.rest;

      // Cross in the whitespace between chapters, tracing an arc above the next title.
      for (let i = 0; i < sections.length; i++) {
        const gapY = stopsY[i] - scroll;
        const progress = ease((height * 0.9 - gapY) / (height * 0.72));
        if (!progress) break;
        const arc = Math.sin(progress * Math.PI);
        x = mix(
          x,
          i === 0
            ? siteX
            : i === 1
              ? guide.x
              : i === 2
                ? rider.x
                : i === 3
                  ? flyer.x
                  : platform.bot.x,
          progress,
        );
        y = mix(
          y,
          i === 0
            ? siteY
            : i === 1
              ? ridgeY
              : i === 2
                ? keepY
                : i === 3
                  ? flyer.y + trainOffset
                  : platform.bot.y + eveningOffset,
          progress,
        );
        // The building site begins where the street ends, so there is no gap to arc through.
        if (i) y = mix(y, gapY - 20 * arc, arc);
        diameter = mix(
          diameter,
          i === 0
            ? siteBot
            : i === 1
              ? ridgeBot
              : i === 2
                ? keepBot
                : i === 3
                  ? trainBot
                  : eveningBot,
          progress,
        );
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
      bot.style.setProperty("--peek-size", (heroSize * floor) / gap + "px");
      // Unhurried beside the street and the tower, brisker between sections.
      const pace = mix(
        Math.min(1650, width * 1.25),
        Math.max(520, width * 0.5),
        Math.max(onStreet, atSite, onRidge, onKeep, onTrain, onEvening),
      );
      const nextX = horizontal(x, dt, pace, instant);
      // Carry the docked bot with its stage during ordinary scrolling. The
      // spring handles local flight and any excess from a large scroll jump.
      const scrollStep = Math.max(-height * 0.04, Math.min(height * 0.04, scroll - previousScroll));
      const slide = Math.max(-height * 0.04, Math.min(height * 0.04, offset - previousOffset));
      const stageShift =
        -scrollStep * Math.min(previousLock, lock) +
        slide * Math.min(previousStreet, onStreet) +
        Math.max(-height * 0.04, Math.min(height * 0.04, siteOffset - previousSiteOffset)) *
          Math.min(previousSite, atSite) +
        Math.max(-height * 0.04, Math.min(height * 0.04, ridgeOffset - previousRidgeOffset)) *
          Math.min(previousRidge, onRidge) +
        Math.max(-height * 0.04, Math.min(height * 0.04, keepOffset - previousKeepOffset)) *
          Math.min(previousKeep, onKeep) +
        Math.max(-height * 0.04, Math.min(height * 0.04, trainOffset - previousTrainOffset)) *
          Math.min(previousTrain, onTrain) +
        Math.max(-height * 0.04, Math.min(height * 0.04, eveningOffset - previousEveningOffset)) *
          Math.min(previousEvening, onEvening);
      const nextY = vertical(y, dt, height * 1.35, instant, stageShift);
      const nextSize = resize(diameter, dt, Math.max(420, stageSize * 1.9), instant);
      const arrived = Math.hypot(nextX - x, nextY - y, nextSize - diameter) < 2;
      if (playing && arrived && scroll <= 1) {
        awayFromHero = false;
        pose = "Greeting";
      }
      const settling =
        nextX !== x || nextY !== y || nextSize !== diameter || floor !== gap * (1 - launch);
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
      previousSite = atSite;
      previousSiteOffset = siteOffset;
      previousRidge = onRidge;
      previousRidgeOffset = ridgeOffset;
      previousKeep = onKeep;
      previousKeepOffset = keepOffset;
      previousTrain = onTrain;
      previousTrainOffset = trainOffset;
      previousEvening = onEvening;
      previousEveningOffset = eveningOffset;
      lastX = x;
      const tilt =
        (bank + 5 * (1 - (2 * x) / width)) *
        (1 - lock) *
        (1 - Math.max(onStreet, atSite, onRidge, onKeep, onTrain, onEvening) * 0.6);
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
          document
            .elementsFromPoint(sx, sy)
            .some((el) => !bot.contains(el) && el.closest("button,a,input")),
        );
        bot.dataset.over = over ? "control" : "";
      }
      const side = x < width / 2 ? "left" : "right";
      if (bot.dataset.side !== side) bot.dataset.side = side;
      bot.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%) scale(${scale})`;
      bot.style.setProperty("--bank", playing ? `${tilt}deg` : "0deg");
      bot.style.setProperty("--inverse", String(1 / scale));
      stage.style.setProperty("--arrival", String(lock));
      const inDemo =
        lock > (wasDocked ? 0.7 : 0.85) ||
        onStreet > 0.5 ||
        atSite > 0.5 ||
        onRidge > 0.5 ||
        onKeep > 0.5 ||
        onTrain > 0.5 ||
        onEvening > 0.5;
      const settled = Math.abs(journey - Math.round(journey)) < 0.14;
      const level = Math.abs(ride - Math.round(ride)) < 0.14 && ride > -0.2;
      const siteState =
        onEvening > 0.5
          ? onEvening > 0.9 && Math.abs(platform.bot.x - x) < 24
            ? "working"
            : "walking"
          : onTrain > 0.5
            ? onTrain > 0.9 && restingAt(softTrain)
              ? "working"
              : "walking"
            : onKeep > 0.5
              ? level && onKeep > 0.9
                ? "working"
                : "walking"
              : onRidge > 0.5
                ? settled && onRidge > 0.9
                  ? "working"
                  : "walking"
                : atSite <= 0.5
                  ? "no"
                  : stand.resting && atSite > 0.9 && Math.abs(siteX - x) < 24
                    ? "working"
                    : "walking";
      if (siteState !== lastSite) setOnSite((lastSite = siteState));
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
    for (const element of [
      hero,
      stage,
      street,
      site,
      ridge,
      keep,
      train,
      evening,
      ...sections.map((s) => s.element),
      document.body,
    ]) {
      observer.observe(element);
    }
    measure();
    window.addEventListener("pointermove", track, { passive: true });
    document.addEventListener("pointerleave", release);
    window.addEventListener("blur", release);
    app.addEventListener("click", recheck);
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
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

  const state =
    onSite !== "no" && playing
      ? onSite === "working"
        ? siteAct
        : "Travelling"
      : !playing || docked
        ? act
        : scene;
  return (
    <div
      className="bot-companion"
      ref={ref}
      inert={!playing}
      data-playing={playing && active}
      data-state={state}
      data-docked={docked}
      data-hovered={hover}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={() => setHover(false)}
    >
      <a
        href="#bots"
        onClick={(event) => {
          if (docked) event.preventDefault();
        }}
        aria-label="Meet the bots"
      >
        <span className="companion-avatar">
          <KingsBot
            companion
            onStatus={onStatus}
            hovered={hover}
            gaze={gaze}
            reaction={reaction}
            state={state}
            playing={playing && active}
            visible={active}
          />
        </span>
        <span className="companion-hint" aria-hidden="true">
          Meet the bots
        </span>
      </a>
    </div>
  );
}
