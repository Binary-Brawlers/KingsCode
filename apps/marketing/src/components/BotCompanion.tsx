"use client";

import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BotPoster, KingsBot, type BotState } from "./KingsBot";

const scenes = [
  { id: "interface", pose: "Reviewing" },
  { id: "bots", pose: "Curious", crossing: 0.4 },
  { id: "workflows", pose: "Building" },
  { id: "agents", pose: "Handoff", crossing: 0 },
  { id: "architecture", pose: "Thinking" },
  { id: "download", pose: "Shipping", crossing: 0 },
] as const;

// Cross the page in the whitespace between sections. During a crossing the
// bot's height tracks that gap exactly, including when scrolling backwards.
function flight(gaps: number[], width: number, height: number, size: number) {
  const gutter = Math.max(width * 0.06, (width - 1120) / 2);
  const edge =
    width < 1024 ? size / 2 + 4 : Math.min(size / 2 + 16, Math.max(size / 2, gutter / 2));
  const high = Math.max(92 + size / 2, height * 0.33);
  const low = Math.max(high + 1, Math.min(height * 0.76, height - size / 2 - 8));
  const bottom = height - size / 2 - Math.min(44, height * 0.05);
  let fromRight = true;
  let previous = -Math.max(0, window.scrollY);
  let start = bottom;
  for (const gap of gaps) {
    if (gap < high) {
      fromRight = !fromRight;
      previous = gap - high;
      start = high;
      continue;
    }
    const side = fromRight ? width - edge : edge;
    if (gap <= low) {
      const t = (low - gap) / (low - high);
      const ease = t * t * (3 - 2 * t);
      const bank = Math.sin(t * Math.PI) * (fromRight ? -1 : 1);
      return { x: side + (width - 2 * side) * ease, y: gap, bank };
    }
    const t = -previous / (gap - low - previous);
    const arc = Math.sin(t * Math.PI);
    return {
      x: side + (fromRight ? -1 : 1) * Math.max(0, (width - 1390) * 0.04) * arc,
      y: start + (low - start) * t - arc * (start === bottom ? 0.24 : 0.06) * height,
      bank: 0,
    };
  }
  const t = Math.min(1, -previous / height);
  return { x: fromRight ? width - edge : edge, y: high + (bottom - high) * t, bank: 0 };
}

// Phones have no empty side gutter. Look for the nearest open stretch on
// the current side, giving buttons priority if text takes up the whole screen.
function clearance(x: number, y: number, size: number, height: number) {
  const radius = size / 2 + 4;
  const boxes = Array.from(
    document.querySelectorAll(
      "main section :is(a,button:not(.window),h1,h2,h3,h4,p,code,.window-bar,.bot-speech,.stack), footer :is(a,p,strong)",
    ),
    (element) => ({ rect: element.getBoundingClientRect(), control: element.matches("a,button") }),
  )
    .filter(
      ({ rect }) =>
        rect.width &&
        rect.left < x + radius &&
        rect.right > x - radius &&
        rect.bottom > 68 &&
        rect.top < height,
    )
    .sort((a, b) => a.rect.top - b.rect.top);
  for (const controlsOnly of [false, true]) {
    let above = y;
    let below = y;
    for (const { rect, control } of boxes) {
      if (controlsOnly && !control) continue;
      if (below > rect.top - radius && below < rect.bottom + radius) below = rect.bottom + radius;
    }
    for (let i = boxes.length - 1; i >= 0; i--) {
      const { rect, control } = boxes[i];
      if (controlsOnly && !control) continue;
      if (above < rect.bottom + radius && above > rect.top - radius) above = rect.top - radius;
    }
    const up = above > 68 + radius;
    const down = below < height - radius;
    if (up || down) return (up && (!down || y - above < below - y) ? above : below) - y;
  }
  return 0;
}

export function BotCompanion({ playing, active }: { playing: boolean; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [dismissed, setDismissed] = useState(false);
  const [scene, setScene] = useState<BotState>("Greeting");
  const [idle, setIdle] = useState<BotState | null>(null);
  const [hover, setHover] = useState(false);

  useEffect(() => {
    const bot = ref.current;
    if (!bot || !active) return;
    const sections = scenes.map((scene) => ({
      ...scene,
      element: document.getElementById(scene.id)!,
    }));
    let frame = 0;
    let dream: number;
    let sleep: number;
    function move() {
      frame = 0;
      if (!bot) return;
      const width = document.documentElement.clientWidth;
      const height = window.innerHeight;
      const size = bot.offsetWidth;
      let pose: BotState = "Greeting";
      const gaps: number[] = [];
      for (const scene of sections) {
        const top = scene.element.getBoundingClientRect().top;
        if (window.scrollY > 32 && top <= height * 0.46) pose = scene.pose;
        if ("crossing" in scene) gaps.push(top + scene.crossing * size);
      }
      setScene(pose);
      const { x, y, bank } = playing
        ? flight(gaps, width, height, size)
        : { x: width - size / 2 - 6, y: height - size / 2 - 28, bank: 0 };
      const shift = width < 1024 && !bank ? clearance(x, y, size, height) : 0;
      bot.style.setProperty("--dodge", shift + "px");
      bot.dataset.side = x > width / 2 ? "right" : "left";
      bot.style.setProperty("--flight-x", x - width + size / 2 + "px");
      bot.style.setProperty("--flight-y", y - height + size / 2 + "px");
      bot.style.setProperty("--bank", bank * 13 + "deg");
    }
    function wake() {
      if (!frame) frame = requestAnimationFrame(move);
      if (!playing) return;
      setIdle(null);
      window.clearTimeout(dream);
      window.clearTimeout(sleep);
      dream = window.setTimeout(() => setIdle("Daydream"), 12000);
      sleep = window.setTimeout(() => setIdle("Sleeping"), 32000);
    }
    wake();
    const observer = new ResizeObserver(wake);
    for (const { element } of sections) observer.observe(element);
    window.addEventListener("resize", wake);
    window.addEventListener("scroll", wake, { passive: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.clearTimeout(dream);
      window.clearTimeout(sleep);
      window.removeEventListener("scroll", wake);
      window.removeEventListener("resize", wake);
    };
  }, [active, playing, dismissed]);

  if (dismissed) return null;
  const state = hover ? "Wink" : (idle ?? scene);
  return (
    <div
      className="bot-companion"
      ref={ref}
      data-playing={playing && active}
      data-state={state}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <a
        href="#bots"
        aria-label="Meet the bots"
        onFocus={() => setHover(true)}
        onBlur={() => setHover(false)}
      >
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
