"use client";

import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createFlightPath } from "@/lib/companion";
import { BotPoster, KingsBot, type BotState } from "./KingsBot";

const scenes = [
  { id: "interface", pose: "Reviewing" },
  { id: "bots", pose: "Curious" },
  { id: "workflows", pose: "Building" },
  { id: "agents", pose: "Handoff" },
  { id: "architecture", pose: "Thinking" },
  { id: "download", pose: "Shipping" },
] as const;

export function BotCompanion({ playing, active }: { playing: boolean; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const flight = useRef<Animation | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [scene, setScene] = useState<BotState>("Greeting");
  const [hover, setHover] = useState(false);

  // Travel on the browser's animation clock. Scrolling changes the bot's
  // expression but never cancels a flight or resets its progress.
  useEffect(() => {
    const bot = ref.current;
    if (!bot || !playing || dismissed) return;
    const resetPath = () => {
      const width = document.documentElement.clientWidth;
      const height = window.innerHeight;
      const rect = bot.getBoundingClientRect();
      const radius = bot.offsetWidth / 2;
      if (width <= radius * 2 + 8 || height <= radius * 2 + 100) return;
      const nextFlight = createFlightPath(width, height, radius, {
        x: Math.max(radius, Math.min(width - radius, rect.left + rect.width / 2)),
        y: Math.max(88 + radius, Math.min(height - radius, rect.top + rect.height / 2)),
      });
      const fly = () => {
        const { frames, duration } = nextFlight();
        const keyframes = frames.map(({ x, y, tilt }) => ({
          transform: `translate3d(${x - width + radius}px,${y - height + radius}px,0) rotate(${tilt}deg)`,
        }));
        flight.current?.cancel();
        flight.current = bot.animate(keyframes, { duration, fill: "forwards" });
        flight.current.onfinish = fly;
        if (document.hidden || bot.dataset.state === "Wink") flight.current.pause();
      };
      fly();
    };
    resetPath();
    window.addEventListener("resize", resetPath);
    return () => {
      window.removeEventListener("resize", resetPath);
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
    function updateScene() {
      const section = sections.findLast(
        ({ element }) => element.getBoundingClientRect().top <= innerHeight * 0.46,
      );
      setScene(window.scrollY < 32 ? "Greeting" : (section?.pose ?? "Greeting"));
    }
    updateScene();
    window.addEventListener("resize", updateScene);
    window.addEventListener("scroll", updateScene, { passive: true });
    return () => {
      window.removeEventListener("scroll", updateScene);
      window.removeEventListener("resize", updateScene);
    };
  }, [active, playing, dismissed]);

  if (dismissed) return null;
  function greet() {
    const bot = ref.current;
    if (hover || !bot) return;
    bot.dataset.side = bot.getBoundingClientRect().left < innerWidth / 2 ? "left" : "right";
    setHover(true);
  }
  const state = hover ? "Wink" : scene;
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
            <KingsBot companion index={0} state={state} playing={active} visible={active} />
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
