"use client";

import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BotPoster, KingsBot, type BotState } from "./KingsBot";

const scenes = [
  { id: "interface", pose: "Reviewing" },
  { id: "bots", pose: "Curious" },
  { id: "workflows", pose: "Building" },
  { id: "agents", pose: "Handoff" },
  { id: "architecture", pose: "Thinking" },
  { id: "download", pose: "Shipping" },
] as const;

type Point = { x: number; y: number };
const random = (min: number, max: number) => min + Math.random() * (max - min);
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

// Sample the visible page once per flight. Prefer open space, especially
// around links and buttons, without forcing a fixed route through the page.
function nextFlight(from: Point, width: number, height: number, radius: number) {
  const left = radius + 4;
  const right = width - left;
  const bottom = height - radius - 12;
  const top = Math.min(bottom, 90 + radius);
  const boxes = Array.from(
    document.querySelectorAll(
      "main section :is(a,button,h1,h2,h3,h4,p,code,.window-bar,.bot-speech,.stack), footer :is(a,p,strong)",
    ),
    (element) => ({
      rect: element.getBoundingClientRect(),
      weight: element.matches("a,button:not(.window),.window-bar") ? 8 : 1,
    }),
  ).filter(({ rect }) => rect.width && rect.bottom > 0 && rect.top < height);

  function overlap({ x, y }: Point) {
    let score = 0;
    for (const { rect, weight } of boxes) {
      if (
        x + radius > rect.left &&
        x - radius < rect.right &&
        y + radius > rect.top &&
        y - radius < rect.bottom
      ) {
        score += weight;
      }
    }
    return score;
  }

  // Offer both margins as well as interior points. At least one of the
  // margins is always further away than the minimum travel distance.
  const minDistance = Math.min((right - left) * 0.4, height * 0.32);
  const across = Math.random() < 0.38;
  const options = Array.from({ length: 32 }, (_, i) => {
    const end = {
      x: i % 5 === 0 ? left : i % 5 === 1 ? right : random(left, right),
      y: random(top, bottom),
    };
    const dx = end.x - from.x;
    const dy = end.y - from.y;
    const distance = Math.hypot(dx, dy);
    if (distance < minDistance) return null;
    const bend = random(-0.32, 0.32) * Math.min(1, 600 / Math.max(distance, 1));
    const middle = {
      x: clamp(from.x + dx / 2 - bend * dy, left, right),
      y: clamp(from.y + dy / 2 + bend * dx, top, bottom),
    };
    function at(t: number) {
      const s = 1 - t;
      return {
        x: s * s * from.x + 2 * s * t * middle.x + t * t * end.x,
        y: s * s * from.y + 2 * s * t * middle.y + t * t * end.y,
      };
    }
    const changesSide = (from.x - width / 2) * (end.x - width / 2) < 0;
    const score =
      overlap(end) * 10 +
      overlap(at(0.25)) +
      overlap(at(0.5)) +
      overlap(at(0.75)) +
      (changesSide !== across ? 5 : 0) +
      Math.random();
    return { score, at, distance, dx };
  }).filter((option) => option !== null);
  return options.reduce((best, option) => (option.score < best.score ? option : best));
}

export function BotCompanion({ playing, active }: { playing: boolean; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const flight = useRef<Animation | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [scene, setScene] = useState<BotState>("Greeting");
  const [idle, setIdle] = useState<BotState | null>(null);
  const [hover, setHover] = useState(false);

  // Travel on the browser's animation clock. Scrolling changes the bot's
  // expression but never cancels a flight or resets its progress.
  useEffect(() => {
    const bot = ref.current;
    if (!bot || !playing || dismissed) return;
    function fly() {
      if (!bot) return;
      const width = document.documentElement.clientWidth;
      const height = window.innerHeight;
      const rect = bot.getBoundingClientRect();
      const radius = bot.offsetWidth / 2;
      if (width <= radius * 2 + 8 || height <= radius * 2 + 100) return;
      const from = {
        x: clamp(rect.left + rect.width / 2, radius, width - radius),
        y: clamp(rect.top + rect.height / 2, 88 + radius, height - radius),
      };
      const { at, dx, distance } = nextFlight(from, width, height, radius);
      const frames = Array.from({ length: 21 }, (_, i) => {
        const t = i / 20;
        const { x, y } = at(t);
        const tilt = Math.sin(t * Math.PI) * clamp(dx / 40, -10, 10);
        return {
          transform: `translate3d(${x - width + radius}px,${y - height + radius}px,0) rotate(${tilt}deg)`,
        };
      });
      flight.current?.cancel();
      flight.current = bot.animate(frames, {
        duration: clamp(distance / random(0.11, 0.18), 2600, 9000),
        easing: "cubic-bezier(.36,0,.58,1)",
        fill: "forwards",
      });
      flight.current.onfinish = fly;
      if (document.hidden || bot.dataset.state === "Wink") flight.current.pause();
    }
    fly();
    window.addEventListener("resize", fly);
    return () => {
      window.removeEventListener("resize", fly);
      flight.current?.cancel();
      flight.current = null;
    };
  }, [dismissed, playing]);

  useEffect(() => {
    if (!active || hover) flight.current?.pause();
    else flight.current?.play();
  }, [active, hover, playing]);

  // A scroll can bring new content underneath an in-progress flight. Check
  // the actual element under the bot without recalculating the whole route.
  useEffect(() => {
    const bot = ref.current;
    if (!bot || !active || dismissed) return;
    function checkUnderneath() {
      if (!bot) return;
      const rect = bot.getBoundingClientRect();
      const under = document
        .elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        .find((element) => !bot.contains(element));
      const over = under?.closest("a,button:not(.window),.window-bar")
        ? "control"
        : under?.closest("h1,h2,h3,h4,p,code,pre,.bot-speech")
          ? "copy"
          : "";
      if (bot.dataset.over !== over) bot.dataset.over = over;
    }
    checkUnderneath();
    const timer = playing ? window.setInterval(checkUnderneath, 120) : undefined;
    if (!playing) window.addEventListener("scroll", checkUnderneath, { passive: true });
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("scroll", checkUnderneath);
    };
  }, [active, playing, dismissed]);

  useEffect(() => {
    if (!active || !playing || dismissed) return;
    const sections = scenes.map((scene) => ({
      ...scene,
      element: document.getElementById(scene.id)!,
    }));
    let timer: number;
    function daydream() {
      setIdle(Math.random() < 0.7 ? "Daydream" : "Sleeping");
      timer = window.setTimeout(wake, 4000);
    }
    function wake() {
      const section = sections.findLast(
        ({ element }) => element.getBoundingClientRect().top <= innerHeight * 0.46,
      );
      setScene(window.scrollY < 32 ? "Greeting" : (section?.pose ?? "Greeting"));
      setIdle(null);
      window.clearTimeout(timer);
      timer = window.setTimeout(daydream, random(10000, 17000));
    }
    wake();
    window.addEventListener("resize", wake);
    window.addEventListener("scroll", wake, { passive: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("scroll", wake);
      window.removeEventListener("resize", wake);
    };
  }, [active, playing, dismissed]);

  if (dismissed) return null;
  function greet() {
    const bot = ref.current;
    if (hover || !bot) return;
    bot.dataset.side = bot.getBoundingClientRect().left < innerWidth / 2 ? "left" : "right";
    setHover(true);
  }
  const state = hover ? "Wink" : (idle ?? scene);
  return (
    <div
      className="bot-companion"
      ref={ref}
      data-playing={playing && active}
      data-state={state}
      onPointerMove={greet}
      onPointerDown={greet}
      onPointerLeave={() => setHover(false)}
      onFocus={greet}
      onBlur={() => setHover(false)}
    >
      <a href="#bots" aria-label="Meet the bots">
        <span className="companion-avatar">
          {playing ? (
            <KingsBot index={0} state={state} playing={active} visible={active} />
          ) : (
            <BotPoster index={0} />
          )}
        </span>
        <span className="companion-hint" aria-hidden="true">
          Meet the bots
        </span>
      </a>
      <button type="button" onClick={() => setDismissed(true)} aria-label="Hide floating bot">
        <X size={14} />
      </button>
    </div>
  );
}
