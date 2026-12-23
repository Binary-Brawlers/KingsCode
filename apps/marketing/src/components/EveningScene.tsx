"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { setSiteAct } from "@/lib/bot-act";
import { layoutAt, momentAt, readEvening } from "@/lib/evening";
import { glide } from "@/lib/glide";
import { KINGSCODE_LOGO_DOT, KINGSCODE_LOGO_LETTERS } from "./kingscodeLogo";

/*
 * The last evening, behind the download and the footer. A balloon lowers a
 * crate for your computer onto the landing platform; then night falls, the
 * name rises behind the hills, and the footer comes up with the ground.
 * Where everything stands is worked out in lib/evening.ts.
 */

export type Cargo = "windows" | "mac" | "linux" | "source" | "crown";
const CARGO: readonly Cargo[] = ["windows", "mac", "linux", "source", "crown"];

/** The places along the horizon: where each stands in the art, and its section. */
const places = [
  { name: "Bots", href: "#bots", x: 62, y: 62, w: 150, base: 139 },
  { name: "One task", href: "#workflows", x: 280, y: 34, w: 54, base: 144 },
  { name: "Your agents", href: "#agents", x: 398, y: 22, w: 100, base: 106 },
  { name: "Your computer", href: "#architecture", x: 562, y: 16, w: 146, base: 140 },
];

/** One piece of the scene in its three lights, each fading in over the last. */
function Lights({ art }: { art: string }) {
  return (
    <>
      {["eve", "dusk", "night"].map((light) => (
        <i
          key={light}
          className={light}
          style={
            {
              "--eve": `url(/evening/${art}-eve.webp)`,
              "--dusk": `url(/evening/${art}-dusk.webp)`,
              "--night": `url(/evening/${art}-night.webp)`,
            } as CSSProperties
          }
        />
      ))}
    </>
  );
}

function painter(stage: HTMLElement, delivery: boolean) {
  const one = (selector: string) => stage.querySelector<HTMLElement>(selector)!;
  const all = (selector: string) => [...stage.querySelectorAll<HTMLElement>(selector)];
  const dusk = all(".dusk");
  const night = all(".night");
  const sun = one(".eve-sun");
  const far = one(".eve-far");
  const name = one(".eve-name");
  const kingdom = one(".eve-kingdom");
  const ground = one(".eve-ground");
  const balloon = one(".eve-balloon");
  const rope = one(".eve-rope");
  const crate = one(".eve-crate");
  const bot = stage.querySelector<HTMLElement>(".eve-bot");
  const island = one(".eve-island");
  const trail = one(".eve-places");
  const map = one(".eve-map");
  const cloud = one(".eve-cloud");
  const words = stage.querySelector<HTMLElement>(".download-copy");
  let view = readEvening(stage);
  let half = (bot?.offsetWidth ?? 0) / 2;

  const move = (element: HTMLElement, x: number, y: number) => {
    element.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
  };
  const show = (element: HTMLElement, opacity: number) => {
    element.style.opacity = opacity.toFixed(3);
    element.style.visibility = opacity > 0.004 ? "visible" : "hidden";
  };

  /** `swap` hauls the crate back up (0 to 1) while its cargo is changed. */
  function paint(progress: number, distance: number, remaining: number, swap: number) {
    const { cell, small } = view;
    const moment = momentAt(progress, distance, delivery);
    const place = layoutAt(moment, remaining, view);
    for (const layer of dusk) show(layer, moment.dusk);
    for (const layer of night) show(layer, moment.night);
    move(
      sun,
      view.left + (view.right - view.left) * 0.55,
      place.rest - (97 - 60 * moment.sinking) * cell,
    );
    move(far, -(60 + moment.sinking * 18) * cell, place.base - 110 * cell);
    move(name, view.left, place.word);
    name.style.visibility = moment.turn > 0.06 ? "visible" : "hidden";
    move(kingdom, place.kingdom, place.base - 142 * small);
    move(ground, 0, place.ground - place.rest);

    show(balloon, delivery && moment.leaving < 1 ? 1 : 0);
    move(balloon, place.balloon.x - 68 * cell, place.balloon.y);
    const basket = place.balloon.y + 175 * cell;
    const top = moment.leaving
      ? place.crate.y
      : place.crate.y + (basket + 2 * cell - place.crate.y) * swap;
    move(crate, place.crate.x - 25 * cell, top);
    crate.style.opacity = Math.min(1, (1 - swap) * 8).toFixed(3);
    // The rope hangs from the basket to the crate, and is drawn in once it has let go.
    const hanging = top - basket + 2 * cell;
    const length = moment.leaving ? Math.max(0, 1 - moment.leaving * 5) * 40 * cell : hanging;
    rope.style.transform = `scaleY(${(length / 100).toFixed(4)})`;

    if (bot) move(bot, place.bot.x - half, place.bot.y - half);
    const air = [view.right - 48 * cell, Math.max(84, place.word + 34 * cell)] as const;
    show(island, moment.places);
    move(island, ...air);
    move(cloud, ...air);
    move(map, place.kingdom, place.base - 142 * small);
    show(trail, moment.places);
    trail.inert = moment.places < 0.5;
    if (words) {
      show(words, moment.words);
      words.inert = moment.words < 0.5;
      words.style.transform = `translateY(${((moment.words - 1) * 40).toFixed(1)}px)`;
    }
    return moment;
  }
  return {
    paint,
    measure: () => {
      view = readEvening(stage);
      half = (bot?.offsetWidth ?? 0) / 2;
    },
  };
}

export function EveningScene({
  home,
  cargo,
  still,
  children,
}: {
  /** Where the section links start: empty on the homepage itself. */
  home: string;
  /** What the balloon brings. Without it there is only nightfall. */
  cargo?: Cargo;
  /** One moment that does not follow the scroll: the delivery, or the night. */
  still?: "day" | "night";
  children?: ReactNode;
}) {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const repaint = useRef<(swap?: number) => void>(null);
  const [near, setNear] = useState(false);
  const [dark, setDark] = useState(still === "night");
  const [shown, setShown] = useState(cargo);
  const delivery = !!cargo;

  useEffect(() => {
    const view = stage.current!;
    const { paint, measure } = painter(view, delivery);
    let now = { progress: still === "night" ? 1 : 0.35, distance: 0 };
    let range = 1;
    let top = 0;
    let hauled = 0;
    const draw = (swap = hauled) => {
      hauled = swap;
      // The ground meets the footer, which scrolls by itself, so it follows the page exactly.
      const remaining = still === "night" ? 0 : still ? 1e6 : range - (window.scrollY - top);
      const moment = paint(now.progress, now.distance, remaining, swap);
      setDark(moment.turn > 0.36);
      return moment;
    };
    repaint.current = draw;
    const size = () => {
      measure();
      const box = track.current!.getBoundingClientRect();
      top = box.top + window.scrollY;
      range = Math.max(1, box.height - view.offsetHeight);
      draw();
    };
    const observer = new ResizeObserver(size);
    for (const element of [view, view.querySelector(".eve-name")!, document.body])
      observer.observe(element);
    size();
    const run = glide(track.current!, view, (progress, distance) => {
      // The evening is fetched only as it comes close.
      setNear((last) => last || distance < 2.2);
      if (still) return;
      now = { progress, distance: Math.max(0, Math.min(1, distance)) };
      const { turn } = draw();
      if (delivery && distance < 0.6)
        setSiteAct(turn > 0.9 ? "Goodbye" : turn > 0.12 ? "Saluting" : "Shipping");
    });
    return () => {
      observer.disconnect();
      run.stop();
    };
  }, [delivery, still]);

  // Another computer: the balloon hauls the crate up and brings the right one.
  useEffect(() => {
    if (!cargo) return;
    if (cargo === shown) {
      repaint.current?.(0);
      return;
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setShown(cargo);
      return;
    }
    let frame = 0;
    let changed = false;
    const start = performance.now();
    const haul = (time: number) => {
      const t = Math.min(1, (time - start) / 1100);
      const half = t < 0.45 ? t / 0.45 : (1 - t) / 0.55;
      if (t >= 0.45 && !changed) {
        changed = true;
        setShown(cargo);
      }
      repaint.current?.(Math.max(0, half * half * (3 - 2 * half)));
      if (t < 1) frame = requestAnimationFrame(haul);
    };
    frame = requestAnimationFrame(haul);
    return () => cancelAnimationFrame(frame);
    // Only a new choice starts a swap; `shown` changes in the middle of one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cargo]);

  return (
    <div
      className="eve-track"
      ref={track}
      data-still={still}
      data-near={near}
      data-delivery={delivery}
    >
      <div className="eve-stage" ref={stage} data-bar={dark ? "light" : "page"}>
        <div className="eve-scene" aria-hidden="true">
          <i className="eve-sun" />
          <i className="eve-sky dusk" />
          <i className="eve-sky night" />
          <i className="eve-stars dusk" />
          <i className="eve-stars night" />
          <i className="eve-moon night" />
          <div className="eve-far">
            <Lights art="far" />
          </div>
          <svg className="eve-name" viewBox="512.37 60 1069.46 222.8" fill="currentColor">
            {KINGSCODE_LOGO_LETTERS.map((d) => (
              <path key={d} d={d} />
            ))}
            <circle {...KINGSCODE_LOGO_DOT} />
          </svg>
          <div className="eve-island">
            <i />
          </div>
          <div className="eve-kingdom">
            <Lights art="kingdom" />
          </div>
          <div className="eve-ground">
            <div className="eve-meadow">
              <Lights art="meadow" />
            </div>
            <div className="eve-pad">
              <Lights art="pad" />
            </div>
            <div
              className="eve-crate"
              style={{ "--cargo": CARGO.indexOf(shown ?? "crown") } as CSSProperties}
            >
              <Lights art="crates" />
            </div>
            {/* The bot belongs to the homepage; the other pages have none. */}
            {!home && (
              <div className="eve-bot">
                <span
                  className="build-pose"
                  style={{ backgroundImage: "url(/site/pose-5.webp)" }}
                />
              </div>
            )}
          </div>
          <div className="eve-balloon">
            <i className="eve-rope" />
            <Lights art="balloon" />
          </div>
        </div>
        <div className="eve-frame" aria-hidden="true" />
        <nav className="eve-places" aria-label="Back into the kingdom">
          <div className="eve-map">
            {places.map(({ name, href, x, y, w, base }) => (
              <a
                key={name}
                href={home + href}
                style={{ "--x": x, "--y": y, "--w": w, "--h": base - y + 24 } as CSSProperties}
              >
                {name}
              </a>
            ))}
          </div>
          <a className="eve-cloud" href="/cloud">
            Cloud
          </a>
        </nav>
        {children}
      </div>
    </div>
  );
}
