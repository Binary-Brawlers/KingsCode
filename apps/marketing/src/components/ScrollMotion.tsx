"use client";

import { useEffect } from "react";
import { smoothWheel } from "@/lib/smooth-wheel";

// The plain parts between the scenes. The scenes move with the scroll themselves.
const REVEAL_SELECTOR = [".ridge-why p", ".build-more h3", ".build-more li", ".desk"].join(", ");

/**
 * Progressive-enhancement scroll reveal controller. Uses a single shared
 * IntersectionObserver with GPU-only CSS transitions (transform + opacity),
 * respecting `prefers-reduced-motion: reduce` and keeping SSR content visible.
 */
export function ScrollMotion() {
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    let stop: (() => void) | undefined;
    const update = () => {
      stop?.();
      stop = media.matches ? undefined : smoothWheel();
    };
    update();
    media.addEventListener("change", update);
    return () => {
      stop?.();
      media.removeEventListener("change", update);
    };
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const elements = Array.from(document.querySelectorAll<HTMLElement>(REVEAL_SELECTOR));
    if (!elements.length) return;

    const revealAll = () => {
      document.documentElement.classList.remove("motion-ready");
      for (const el of elements) {
        delete el.dataset.reveal;
        delete el.dataset.revealed;
      }
    };

    if (media.matches) {
      revealAll();
      return;
    }

    const viewportHeight = window.innerHeight || 800;
    const pending: HTMLElement[] = [];

    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      // Never hide content already in or above the viewport on initial load.
      if (rect.top < viewportHeight * 0.94 && !el.matches(".stack")) {
        el.dataset.reveal = "ready";
        el.dataset.revealed = "true";
      } else {
        el.dataset.reveal = "ready";
        el.dataset.revealed = "false";
        pending.push(el);
      }
    }

    document.documentElement.classList.add("motion-ready");

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const target = entry.target as HTMLElement;
          if (target.matches(".stack") && entry.intersectionRatio < 0.3 &&
              entry.boundingClientRect.height < window.innerHeight * 2) continue;
          target.dataset.revealed = "true";
          observer.unobserve(target);
        }
      },
      { threshold: [0.08, 0.3], rootMargin: "0px 0px -6% 0px" },
    );

    for (const el of pending) observer.observe(el);

    const onMotionChange = () => {
      if (media.matches) {
        observer.disconnect();
        revealAll();
      }
    };
    media.addEventListener("change", onMotionChange);

    return () => {
      media.removeEventListener("change", onMotionChange);
      observer.disconnect();
      document.documentElement.classList.remove("motion-ready");
    };
  }, []);

  return null;
}
