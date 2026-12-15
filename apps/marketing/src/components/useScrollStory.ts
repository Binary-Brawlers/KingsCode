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
    let top = 0;
    let range = 1;
    let lastProgress = "";
    let lastIndex = -1;
    const update = () => {
      frame = 0;
      const progress = Math.min(1, Math.max(0, (window.scrollY - top) / range)) * total;
      const fraction = progress.toFixed(3);
      if (fraction !== lastProgress) {
        root.style.setProperty("--progress", fraction);
        lastProgress = fraction;
      }
      const step = Math.min(total - 1, Math.floor(progress));
      if (step !== lastIndex) {
        lastIndex = step;
        setIndex(step);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const measure = () => {
      const rect = element.getBoundingClientRect();
      top = rect.top + window.scrollY;
      range = Math.max(1, rect.height - window.innerHeight);
      schedule();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(document.body);
    measure();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measure);
      observer.disconnect();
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
