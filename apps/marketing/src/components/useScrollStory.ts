"use client";

import { useEffect, useRef, useState } from "react";
import type { Reaction } from "./KingsBot";

/** Wide, tall-enough screens that allow motion get the pinned scroll story. */
export const PINNED_STORY_QUERY =
  "(min-width: 64rem) and (min-height: 620px) and (prefers-reduced-motion: no-preference)";

/**
 * Drives a pinned scroll story: a tall track whose sticky child stays on
 * screen while the page scrolls through `total` steps. Writes the fractional
 * progress to `--progress` on the section, so progress bars never re-render
 * React; only a step change does. Elsewhere, `jump` just selects a step.
 */
export function useScrollStory(total: number, reactions?: readonly Reaction[]) {
  const section = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    const media = window.matchMedia(PINNED_STORY_QUERY);
    const update = () => setPinned(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const element = track.current!;
    const root = section.current!;
    if (!pinned) {
      root.style.removeProperty("--progress");
      return;
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      const rect = element.getBoundingClientRect();
      const range = Math.max(1, rect.height - window.innerHeight);
      const progress = Math.min(1, Math.max(0, -rect.top / range)) * total;
      root.style.setProperty("--progress", progress.toFixed(3));
      setIndex(Math.min(total - 1, Math.floor(progress)));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [pinned, total]);

  // Let the companion bot act out each step as the story reaches it.
  const previous = useRef(index);
  useEffect(() => {
    if (previous.current === index) return;
    previous.current = index;
    const reaction = reactions?.[index];
    if (pinned && reaction) {
      document.dispatchEvent(new CustomEvent("bot-reaction", { detail: reaction }));
    }
  }, [index, pinned, reactions]);

  function jump(target: number) {
    if (!pinned) return setIndex(target);
    const rect = track.current!.getBoundingClientRect();
    const range = rect.height - window.innerHeight;
    const top = window.scrollY + rect.top + ((target + 0.12) / total) * range;
    window.scrollTo({ top, behavior: "smooth" });
  }

  return { section, track, index, pinned, jump };
}
