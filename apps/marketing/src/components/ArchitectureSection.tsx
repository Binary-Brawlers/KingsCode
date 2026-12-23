"use client";

import { ArrowUpRight } from "./LineIcons";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { setSiteAct } from "@/lib/bot-act";
import { glide } from "@/lib/glide";
import {
  GATE,
  leavingAt,
  liftAt,
  litAt,
  openAt,
  progressOf,
  readKeep,
  rideAt,
  riderAt,
  ROOMS,
  sceneAt,
  stopAt,
  wordsAt,
} from "@/lib/keep";
import { GITHUB_REPO_URL } from "@/lib/kingscode-data";
import { GitHubMark } from "./KingsCodeMark";
import type { BotAct } from "./KingsBot";

/*
 * What stays on your computer, and what leaves it. A castle opens like a
 * doll's house and one message rides the lift down through its rooms, each
 * lighting up in turn, then out to the front gate (see lib/keep.ts).
 */

const rooms = [
  {
    title: "You write your message.",
    detail: "The desktop app is the window you work in.",
    source: ["apps/desktop"],
  },
  {
    title: "It’s passed to the right agent.",
    detail:
      "The engine behind the app only answers your own computer, unless you turn on remote access.",
    source: ["crates/daemon"],
  },
  {
    title: "Your agents get to work.",
    detail:
      "KingsCode runs the Claude Code, Codex and other agents you already have, with your own logins.",
    source: ["crates/agents"],
  },
  {
    title: "Everything is written down.",
    detail: "Projects, conversations and checkpoints are kept in a folder on your own disk.",
    source: ["crates/core"],
  },
  {
    title: "Commands run for real.",
    detail: "Terminals are real terminals, and each task can have its own copy of your code.",
    source: ["crates/pty", "crates/git"],
  },
];
const ROOM_NAMES = [
  "The window room",
  "The post room",
  "The workshop",
  "The library",
  "The engine room",
];
const leaves = [
  ["Your messages", "and the code an agent reads go to that agent’s provider."],
  ["Your commits", "go out when you push them."],
  ["Usage reports", "stay off until you turn them on, and never include your prompts or code."],
];
const acts: readonly (readonly [BotAct, BotAct])[] = [
  ["Presenting", "Nodding"],
  ["Reading", "Nodding"],
  ["Conducting", "Relaying"],
  ["Searching", "Reading"],
  ["Showing", "Nodding"],
  ["Saluting", "Celebrating"],
];
const banners = ["/claude.svg", "/codex.svg", "/antigravity.png", "/opencode.svg"];
const stops = [...rooms.keys(), GATE];

const at = (x: number, y: number, w: number, h: number) =>
  ({ "--x": x, "--y": y, "--w": w, "--h": h }) as CSSProperties;

/** A small window of the progress row: dark, or lit. */
function Pane({ lit }: { lit?: boolean }) {
  return (
    <svg viewBox="0 0 10 14" data-lit={lit} aria-hidden="true">
      <path
        className="frame"
        d="M2 0h6v1H2zM1 1h1v1H1zM8 1h1v1H8zM0 2h1v10H0zM9 2h1v10H9zM0 12h10v2H0z"
      />
      <path className="glass" d="M2 1h6v1H2zM1 2h8v10H1z" />
      {lit && <path fill="#fff0b0" d="M2 2h3v4H2z" />}
      <path className="bars" d="M4 1h2v11H4zM1 6h8v1H1z" />
    </svg>
  );
}

/** Puts one moment of the way down on the page. */
function painter(stage: HTMLElement) {
  const one = (selector: string) => stage.querySelector<HTMLElement>(selector)!;
  const all = (selector: string) => [...stage.querySelectorAll<HTMLElement>(selector)];
  const world = one(".keep-world");
  const far = one(".keep-far");
  const doors = all(".keep-front");
  const lights = all(".keep-light");
  const marks = all(".keep-mark");
  const lift = one(".keep-lift");
  const rope = one(".keep-rope");
  const letter = one(".keep-letter");
  const birds = all(".keep-bird");
  const cart = one(".keep-cart");
  const bot = one(".keep-bot");
  const words = all(".keep-words");
  const buttons = all(".keep-steps button");
  let view = readKeep(stage);

  function paint(progress: number) {
    const { cell } = view;
    const ride = rideAt(progress);
    const scene = sceneAt(ride, view);
    const move = (element: HTMLElement, x: number, y: number) => {
      element.style.transform = `translate3d(${(x * cell).toFixed(1)}px, ${(y * cell).toFixed(1)}px, 0)`;
    };
    world.style.transform = `translate3d(${scene.x.toFixed(1)}px, ${scene.y.toFixed(1)}px, 0)`;
    // The hills are far off, so they pass more slowly.
    const lowest = view.height - 586 * cell;
    far.style.transform = `translate3d(${(scene.x * 0.6 + (view.right - 588 * cell) * 0.4).toFixed(1)}px, ${((scene.y - lowest) * 0.42 + lowest + 370 * cell).toFixed(1)}px, 0)`;

    const open = openAt(progress);
    doors.forEach((door, i) => {
      door.style.transform = `perspective(${(870 * cell).toFixed(0)}px) rotateY(${((i ? 90 : -90) * open).toFixed(2)}deg)`;
      door.style.visibility = open < 0.999 ? "visible" : "hidden";
    });
    lights.forEach((light, i) => {
      const lit = litAt(ride, i);
      light.style.opacity = lit.toFixed(3);
      buttons[i].style.setProperty("--lit", lit.toFixed(3));
    });
    const out = leavingAt(progress);
    buttons[GATE].style.setProperty("--lit", Math.min(1, out * 2).toFixed(3));
    const bright = litAt(ride, 2);
    for (const mark of marks) mark.style.opacity = (0.35 + bright * 0.65).toFixed(3);

    const cage = liftAt(ride);
    move(lift, cage.x, cage.y);
    rope.style.transform = `scaleY(${((cage.y - 131) / 100).toFixed(4)})`;
    // The letter is handed over in the first room, and leaves by the gate.
    const carried = Math.min(1, Math.max(0, ride + 1));
    move(letter, cage.x + 40, cage.y + 24);
    letter.style.opacity = Math.max(0, Math.min(1, carried * 4 - 3) * (1 - out * 3)).toFixed(3);

    birds.forEach((bird, i) => {
      // They fly out over the wall and away above the road, one after the other.
      const flown = Math.max(0, out * 1.35 - i * 0.42);
      move(
        bird,
        236 - flown * 150,
        496 - Math.min(1, flown * 2.4) * (24 - i * 8) + Math.sin(flown * 12) * 2.5,
      );
      bird.style.opacity = Math.min(1, flown * 5).toFixed(3);
    });
    move(cart, 128 - out * 44, 518);
    const rider = riderAt(ride, view);
    bot.style.transform = `translate3d(calc(${rider.x.toFixed(1)}px - 50%), calc(${rider.y.toFixed(1)}px - 50%), 0)`;

    words.forEach((element, i) => {
      const { shown, drift } = wordsAt(progress, i);
      element.style.visibility = shown > 0.01 ? "visible" : "hidden";
      element.style.opacity = shown.toFixed(3);
      element.style.transform = `translateY(${(-drift * (drift > 0 ? 10 : 20)).toFixed(1)}px)`;
    });
  }
  return {
    paint,
    measure: () => {
      view = readKeep(stage);
    },
  };
}

export function ArchitectureSection() {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [reduced, setReduced] = useState(true);
  const [still, setStill] = useState(0);
  const [stop, setStop] = useState(0);
  const [seen, setSeen] = useState(false);
  const [near, setNear] = useState(false);
  const [beat, setBeat] = useState(0);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const { paint, measure } = painter(stage.current!);
    const show = (progress: number) => {
      paint(progress);
      setStop(stopAt(progress));
    };
    const observer = new ResizeObserver(() => {
      measure();
      if (reduced) show(progressOf(still));
      else run?.refresh();
    });
    observer.observe(stage.current!);
    observer.observe(stage.current!.querySelector(".keep-scene")!);
    const run = glide(track.current!, stage.current!, (progress, distance, past) => {
      // The castle is fetched only as it comes close.
      setNear((last) => last || distance < 2.2);
      if (reduced) return;
      show(progress);
      // Another section directs the bot as soon as this one has scrolled past.
      setSeen(distance < 0.6 && !past);
    });
    if (reduced) show(progressOf(still));
    return () => {
      observer.disconnect();
      run.stop();
    };
  }, [reduced, still]);

  useEffect(() => {
    setBeat(0);
    if (!seen) return;
    const timer = setInterval(() => setBeat((value) => value + 1), 4200);
    return () => clearInterval(timer);
  }, [seen, stop]);
  useEffect(() => {
    if (seen) setSiteAct(acts[stop][beat % 2]);
  }, [seen, stop, beat]);

  function visit(next: number) {
    if (reduced) return setStill(next);
    const range = track.current!.offsetHeight - stage.current!.offsetHeight;
    window.scrollTo({
      top: track.current!.getBoundingClientRect().top + window.scrollY + progressOf(next) * range,
      behavior: "smooth",
    });
  }

  return (
    <section id="architecture" className="block-section keep" data-near={near}>
      <div className="keep-track" ref={track}>
        <div className="keep-stage" ref={stage} data-bar="page">
          <div className="keep-copy">
            <h2>
              KingsCode lives <span>on your computer.</span>
            </h2>
            <div className="keep-steps" role="group" aria-label="Rooms">
              {stops.map((i) => (
                <button
                  key={i}
                  type="button"
                  className={i === GATE ? "to-gate" : undefined}
                  aria-label={i === GATE ? "The front gate" : `Room ${i + 1}: ${ROOM_NAMES[i]}`}
                  aria-current={i === stop ? "step" : undefined}
                  onClick={() => visit(i)}
                >
                  {i === GATE ? (
                    <svg viewBox="0 0 16 14" aria-hidden="true">
                      <path
                        className="frame"
                        d="M0 2h2V1h1v1h1V1h1v1h6V1h1v1h1V1h1v1h2v12h-3V8h-1V6H4v2H3v6H0z"
                      />
                      <path className="glass" d="M4 6h8v2h1v6H3V8h1z" />
                      <path className="glow" d="M4 6h8v2h1v6H3V8h1z" />
                    </svg>
                  ) : (
                    <>
                      <Pane />
                      <Pane lit />
                    </>
                  )}
                </button>
              ))}
              <p className="sr-only">
                {stop === GATE ? "The front gate" : `Room ${stop + 1} of ${ROOMS}`}
              </p>
            </div>
            <div className="keep-panels">
              {rooms.map((room, i) => (
                <div
                  key={room.title}
                  className="keep-words"
                  data-on={i === stop}
                  inert={i !== stop}
                >
                  <h3>{room.title}</h3>
                  <p>{room.detail}</p>
                  <p className="keep-source">
                    {room.source.map((path) => (
                      <a key={path} href={`${GITHUB_REPO_URL}/tree/main/${path}`}>
                        {path} <ArrowUpRight size={14} aria-hidden="true" />
                      </a>
                    ))}
                  </p>
                </div>
              ))}
              <div className="keep-words" data-on={stop === GATE} inert={stop !== GATE}>
                <h3>And this is what goes out.</h3>
                {leaves.map(([what, how]) => (
                  <p key={what}>
                    <b>{what}</b> {how}
                  </p>
                ))}
              </div>
            </div>
          </div>

          <div className="keep-scene" aria-hidden="true">
            <i className="keep-far" />
            <div className="keep-world">
              <i className="keep-land art" style={at(-130, 492, 947, 94)} />
              <i className="keep-lever art" style={at(44, 502, 20, 40)} />
              <i className="keep-castle art" style={at(170, 0, 428, 586)} />
              <i className="keep-dark art" style={at(392, 122, 188, 420)} />
              {rooms.map((room, i) => (
                <i
                  key={room.title}
                  className="keep-light art"
                  style={{ ...at(392, 122 + 84 * i, 188, 80), "--room": i } as CSSProperties}
                />
              ))}
              {banners.map((src, i) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={src}
                  className="keep-mark art"
                  src={src}
                  alt=""
                  style={at(411 + i * 45, 306, 14, 14)}
                  data-flip={i % 2 === 1}
                />
              ))}
              <i className="keep-rope art" style={at(355, 131, 2, 100)} />
              <i className="keep-lift art" style={at(0, 0, 56, 64)} />
              <i className="keep-letter art" style={at(0, 0, 11, 7)} />
              <i className="keep-cart art" style={at(0, 0, 41, 28)} />
              <i className="keep-bird art" style={at(0, 0, 28, 30)} />
              <i className="keep-bird art" style={at(0, 0, 28, 30)} />
              <i className="keep-front art" style={at(316, 122, 137, 420)} />
              <i className="keep-front right art" style={at(453, 122, 137, 420)} />
            </div>
            <div className="keep-bot">
              <span
                className="build-pose"
                style={{ backgroundImage: `url(/site/pose-${[6, 0, 3, 0, 3, 5][stop]}.webp)` }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="keep-open">
        <div className="wrap">
          <p>
            KingsCode is written in Rust, and it’s open source. You can read every line that runs on
            your computer.
          </p>
          <a className="text-link" href={GITHUB_REPO_URL}>
            <GitHubMark /> Read the code <ArrowUpRight size={16} aria-hidden="true" />
          </a>
        </div>
      </div>
    </section>
  );
}
