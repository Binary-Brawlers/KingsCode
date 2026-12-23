"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useSiteAct } from "@/lib/bot-act";
import { glide } from "@/lib/glide";
import {
  between,
  clock,
  clockHands,
  dayAt,
  moments,
  NIGHT,
  skyAt,
  streetShift,
  wordsAt,
} from "@/lib/street";
import { BotCompanion, type Place } from "./BotCompanion";
import { KingsBot, type BotAct, type BotRenderStatus } from "./KingsBot";
import { Pause, Play } from "./LineIcons";

type Answer = "keep" | "delete" | null;

// What the bot performs once it reaches a workshop, one act after another.
const routines: BotAct[][] = [
  ["Guarding", "Hushing"],
  ["Reading", "Sipping"],
  ["Searching", "Bug found"],
  ["Stamping", "Presenting"],
  ["Sweeping", "Asking", "Waiting"],
  ["Sleeping", "Dreaming"],
];

function actFor(moment: number, beat: number, answer: Answer): BotAct {
  if (moment === 4 && answer) {
    if (beat) return "Tidied";
    return answer === "keep" ? "Saluting" : "Sweeping";
  }
  // The cleanup sweeps once, then keeps asking until it hears from you.
  if (moment === 4 && beat) return beat % 2 ? "Asking" : "Waiting";
  return routines[moment][beat % routines[moment].length];
}

const outcomes = {
  keep: "Kept. spike/new-editor stays right where it is.",
  delete: "Deleted. spike/new-editor and its uncommitted work are gone.",
};

// Art placed on the street's grid: squares from the middle, and up from the bottom.
const at = (x: number, bottom: number, w: number, h: number) =>
  ({ "--x": x, "--b": bottom, "--w": w, "--h": h }) as CSSProperties;
const lights = [
  ["guard", at(-290, 38, 64, 82)],
  ["post", at(-198, 51, 62, 54)],
  ["signal", at(-94, 50, 62, 101)],
  ["printer", at(65, 48, 63, 60)],
  ["barn", at(169, 38, 70, 68)],
] as const;
const logs = [
  [265, 51],
  [273, 51],
  [269, 58],
];
const clouds = [
  [1, 34, 37],
  [2, 2, 9],
  [3, 12, 25],
  [3, -70, 49],
  [2, 82, 49],
];

export function BotShowcase() {
  const dock = useRef<HTMLSpanElement>(null);
  const street = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const [desktop, setDesktop] = useState(false);
  const [reduced, setReduced] = useState(true);
  const [tabActive, setTabActive] = useState(true);
  const [paused, setPaused] = useState<boolean | null>(null);
  const [renderStatus, setRenderStatus] = useState<BotRenderStatus>("loading");
  // -1 is before the street arrives; with motion off, buttons set the moment.
  const [moment, setMoment] = useState(-1);
  const [near, setNear] = useState(false);
  const [visited, setVisited] = useState(false);
  const [onScreen, setOnScreen] = useState(false);
  const [onStreet, setOnStreet] = useState(false);
  const [resting, setResting] = useState(true);
  // The place a later section keeps for the bot on phones, while it is on screen.
  const [onSite, setOnSite] = useState<string | null>(null);
  const siteAct = useSiteAct();
  const [answer, setAnswer] = useState<Answer>(null);
  const [place, setPlace] = useState<Place>(null);
  const [beat, setBeat] = useState(0);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const playing = !(paused ?? reduced);
  const current = Math.max(0, moment);
  const live = playing && renderStatus === "ready";

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const wide = window.matchMedia("(min-width: 64rem)");
    const update = () => {
      setReduced(media.matches);
      setDesktop(wide.matches);
    };
    const visibility = () => setTabActive(!document.hidden);
    visibility();
    update();
    wide.addEventListener("change", update);
    media.addEventListener("change", update);
    document.addEventListener("visibilitychange", visibility);
    const element = document.createElement("div");
    element.className = "bot-host";
    setHost(element);
    return () => {
      wide.removeEventListener("change", update);
      media.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  // The day follows the scroll: the clock, the sky, the clouds and the street
  // all move with it, a touch behind so that a mouse wheel's steps melt away.
  const still = useRef<(day: number) => void>(null);
  useEffect(() => {
    const track = street.current!;
    const view = stage.current!;
    const all = (selector: string) => [...view.querySelectorAll<HTMLElement>(selector)];
    const layers = [all(".day"), all(".dusk"), all(".night")];
    const clouds = all(".street-clouds i");
    const [edge] = all(".edge");
    const world = view.querySelector<HTMLElement>(".street-world")!;
    const hands = view.querySelector(".street-clock path")!;
    const [figures, half] = all(".street-time span");
    const words = all(".street-job, .street-night");
    const time = view.querySelector<HTMLElement>(".street-time")!;
    const sun = view.querySelector<HTMLElement>(".street-sun")!;
    const moon = view.querySelector<HTMLElement>(".street-moon")!;
    let width = 0;
    let cell = 2;
    let minute = -1;

    function paint(progress: number, arriving: number) {
      const day = dayAt(progress);
      // Words drift up and hand over to the next, as they would on a page.
      words.forEach((element, i) => {
        const { shown, drift } = wordsAt(progress, i);
        const { style } = element;
        style.visibility = shown > 0.01 ? "visible" : "hidden";
        style.opacity = shown.toFixed(3);
        style.transform = `translateY(${(-drift * 26).toFixed(1)}px)`;
      });
      // The clock leaves with the last job, before the night has its say.
      const over = progress * moments.length > NIGHT - 0.5;
      time.style.opacity = over ? wordsAt(progress, NIGHT - 1).shown.toFixed(3) : "1";
      const sky = skyAt(progress);
      for (const [element, { across, height }] of [
        [sun, sky.sun],
        [moon, sky.moon],
      ] as const) {
        element.style.setProperty("--across", across.toFixed(4));
        element.style.setProperty("--height", height.toFixed(4));
      }
      // Each light lies over the one before it. In the dark theme the page is
      // still in the night when the street arrives, and dawn breaks as it does.
      const dark = document.documentElement.classList.contains("dark");
      const light = [day, day - 3, Math.max(day - 4, dark ? arriving : 0)];
      layers.forEach((group, i) => {
        const opacity = Math.max(0, Math.min(1, light[i])).toFixed(3);
        for (const layer of group) {
          if (layer.style.opacity === opacity) continue;
          layer.style.opacity = opacity;
          layer.style.visibility = opacity === "0.000" ? "hidden" : "visible";
        }
      });
      const daylight = Math.max(0, Math.min(1, 1 - (day - 4) * 1.6));
      sun.style.opacity = (dark ? daylight * (1 - arriving) : daylight).toFixed(3);
      // The page's own colour covers the top of the sky until the street is in place.
      edge.style.opacity = arriving.toFixed(3);
      const cover = (1 - 0.84 * Math.max(0, Math.min(1, light[2]))).toFixed(3);
      clouds.forEach((cloud, i) => {
        cloud.style.transform = `translateX(${(-progress * (1 + (i % 3)) * 90).toFixed(1)}px)`;
        cloud.style.opacity = cover;
      });
      const shift = streetShift(day, width, cell);
      const spot = between(day, (moment) => moments[moment].spot);
      world.style.transform = `translateX(${Math.round(shift * cell)}px)`;
      slot.current!.style.transform = `translateX(${((spot + shift) * cell).toFixed(1)}px)`;
      const now = Math.round(between(day, (moment) => moments[moment].time));
      if (now !== minute) {
        minute = now;
        const text = clock(now);
        hands.setAttribute("d", clockHands(now));
        figures.textContent = text.time;
        half.textContent = text.half;
      }
    }
    still.current = (moment) => {
      paint((moment + 0.5) / moments.length, 0);
      // Without motion, plain styles decide which words show.
      for (const element of [...words, time]) element.removeAttribute("style");
    };

    function measure() {
      cell = parseFloat(getComputedStyle(view).getPropertyValue("--c")) || 2;
      width = document.documentElement.clientWidth;
    }
    measure();
    window.addEventListener("resize", measure);
    const run = glide(track, view, (progress, distance) => {
      const length = track.offsetHeight / window.innerHeight;
      const visible = distance < 1.6 && distance > -length;
      // Once loaded, the bot stays loaded.
      setNear((last) => last || distance < 2.6);
      setVisited((last) => last || distance < 1.4);
      setOnStreet(distance < 0.5);
      // On phones the bot also visits the sections that follow.
      const place = [".build", ".ridge", ".keep", ".ride", ".eve"].find((name) => {
        const box = document.querySelector(`${name}-stage`)?.getBoundingClientRect();
        return (
          !!box && box.top < window.innerHeight * 0.5 && box.bottom > window.innerHeight * 0.45
        );
      });
      setOnSite(place ? `${place}-bot` : null);
      setOnScreen(visible || !!place);
      if (reduced) return;
      const arriving = Math.max(0, Math.min(1, distance / 0.16));
      if (visible) paint(progress, arriving);
      const day = dayAt(progress);
      setMoment(arriving > 0.5 ? -1 : Math.round(day));
      setResting(Math.abs(day - Math.round(day)) < 0.12);
    });
    const theme = new MutationObserver(run.refresh);
    theme.observe(document.documentElement, { attributeFilter: ["class"] });
    return () => {
      run.stop();
      theme.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [reduced]);
  useEffect(() => {
    if (reduced) still.current?.(current);
  }, [reduced, current]);

  // Phones have one live bot too. It moves from the headline to the street
  // with its canvas, so it never has to load twice.
  useLayoutEffect(() => {
    if (host && !desktop)
      (onSite ? document.querySelector(onSite) : (onStreet ? slot : dock).current)?.append(host);
  }, [host, desktop, onStreet, onSite]);
  useEffect(() => {
    if (!desktop) setPlace(onStreet ? { moment: current, landed: resting } : null);
  }, [desktop, onStreet, current, resting]);

  // Stills stand in for the bot wherever it is not running.
  useEffect(() => {
    document.documentElement.toggleAttribute("data-live-bot", live);
  }, [live]);

  const landed = place?.landed ? place.moment : null;
  useEffect(() => {
    setBeat(0);
    if (landed === null || !playing || !tabActive) return;
    const timer = setInterval(() => setBeat((value) => value + 1), 4200);
    return () => clearInterval(timer);
  }, [landed, answer, playing, tabActive]);

  const state = !place ? "Ready" : place.landed ? actFor(place.moment, beat, answer) : "Travelling";

  function goTo(index: number) {
    if (reduced) return setMoment(index);
    const track = street.current!;
    const range = track.offsetHeight - stage.current!.offsetHeight;
    window.scrollTo({
      top:
        track.getBoundingClientRect().top +
        window.scrollY +
        ((index + 0.5) / moments.length) * range,
      behavior: "smooth",
    });
  }

  const awake = moment < 0 ? null : moments[moment].shop;

  return (
    <>
      <section className="block-section bots" id="bots">
        <div className="wrap court" data-render-status={renderStatus}>
          {/* The companion bot docks inside the headline, between the words. */}
          <h2 className="court-title">
            <span className="court-title-lead">
              <span>Bots that</span>{" "}
              <span className="court-dock" aria-hidden="true">
                <span className="main-bot" ref={dock} />
              </span>{" "}
              <span>work</span>
            </span>{" "}
            <span className="court-title-tail">while you’re away.</span>
          </h2>
          <p className="court-sub">
            Give a bot a job and a time, or something to watch for. Here’s one Friday, and five jobs
            done.
          </p>
        </div>

        <div className="street" ref={street}>
          <div
            className="street-stage"
            ref={stage}
            data-moment={moment}
            data-live={live}
            data-bar={current === NIGHT ? "light" : "dark"}
          >
            <div className="street-sky" aria-hidden="true">
              <i />
              <i className="day" />
              <i className="dusk" />
              <i className="night" />
              <b className="street-sun" />
              <b className="street-moon" />
              <i className="edge" />
            </div>
            <div className="street-clouds" aria-hidden="true">
              {clouds.map(([kind, x, y], i) => (
                <i
                  key={i}
                  data-kind={kind}
                  style={{ "--left": `${50 + x / 2}%`, "--top": `${y}%` } as CSSProperties}
                />
              ))}
            </div>
            <div className="street-world" aria-hidden="true">
              <i className="street-far" />
              <i className="street-far dusk" />
              <i className="street-far night" />
              <i className="street-art" />
              <i className="street-art dusk" />
              <i className="street-art night" />
              {lights.map(([shop, place]) => (
                <i
                  key={shop}
                  className="street-light"
                  data-shop={shop}
                  data-awake={awake === shop}
                  style={place}
                />
              ))}
              <i
                className="street-alarm"
                data-awake={awake === "signal"}
                style={at(-56, 142, 9, 9)}
              />
              <i
                className="street-notes"
                data-awake={awake === "printer"}
                style={at(104, 86, 22, 25)}
              />
              {logs.map(([x, y], i) => (
                <i
                  key={i}
                  className="street-log"
                  style={at(x, y, 7, 7)}
                  data-gone={moment >= 4 && (i > 0 || answer === "delete")}
                />
              ))}
              <svg className="street-clock" viewBox="-14 -14 29 29" style={at(1, 150, 29, 29)}>
                <path d={clockHands(moments[0].time)} />
              </svg>
            </div>

            <div className="street-bot" ref={slot} aria-hidden="true">
              {!live && onStreet && (
                // Without motion, the same bot holds one pose from each act.
                <span
                  className="street-pose"
                  style={{ backgroundImage: `url(/bots/pose-${current}.webp)` }}
                />
              )}
            </div>

            <div className="street-copy">
              <p className="street-time" aria-hidden="true" data-on={current !== NIGHT}>
                <span>8:00</span> <span>AM</span>
              </p>
              {moments.slice(0, NIGHT).map(({ name, update }, i) => (
                <div className="street-job" key={name} data-on={current === i}>
                  <h3>{name}</h3>
                  <p aria-live={i === 4 ? "polite" : undefined}>
                    {i === 4 && answer ? outcomes[answer] : update}
                  </p>
                  {i === 4 && (
                    <div className="street-answer" role="group" aria-label="Your answer">
                      <button
                        type="button"
                        aria-pressed={answer === "keep"}
                        onClick={() => setAnswer("keep")}
                      >
                        Keep it
                      </button>
                      <button
                        type="button"
                        aria-pressed={answer === "delete"}
                        onClick={() => setAnswer("delete")}
                      >
                        Delete it
                      </button>
                    </div>
                  )}
                </div>
              ))}
              <div className="street-night" data-on={current === NIGHT}>
                <h3>What should your first bot do?</h3>
                <p>
                  Start from 19 ready-made bots, or describe your own in one sentence. They work
                  whenever KingsCode is running.
                </p>
                <a className="button primary" href="#download">
                  Download KingsCode
                </a>
              </div>
            </div>

            <div className="street-day">
              <ol aria-label="One Friday">
                {moments.slice(0, NIGHT).map(({ time, name }, i) => {
                  const text = clock(time);
                  return (
                    <li key={name}>
                      <button
                        type="button"
                        aria-current={moment === i ? "step" : undefined}
                        onClick={() => goTo(i)}
                      >
                        <span>
                          {text.time}
                          <small> {text.half}</small>
                        </span>{" "}
                        <span>{name}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
              {!reduced && (
                <button
                  className="play-toggle"
                  type="button"
                  onClick={() => setPaused(playing)}
                  aria-label={playing ? "Pause bot animation" : "Play bot animation"}
                >
                  {playing ? <Pause size={14} /> : <Play size={14} />}
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
      {host &&
        !desktop &&
        near &&
        playing &&
        createPortal(
          <KingsBot
            state={onSite ? siteAct : state}
            playing={playing && tabActive && onScreen}
            visible={onScreen && tabActive}
            onStatus={setRenderStatus}
          />,
          host,
        )}
      {desktop && (playing || visited) && (
        <BotCompanion
          playing={playing}
          active={tabActive && (playing || onScreen)}
          act={state}
          onPlace={setPlace}
          onStatus={setRenderStatus}
        />
      )}
    </>
  );
}
