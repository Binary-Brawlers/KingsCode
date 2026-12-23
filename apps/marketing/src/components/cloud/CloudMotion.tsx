"use client";

import { useEffect } from "react";

/*
 * Scroll motion for /cloud. Two kinds, both skipped for reduced motion:
 *
 * - data-in: arrives once, the first time it comes into view. The look of each
 *   arrival lives in cloud.css.
 * - Depth: pieces of sky (data-drift) move a little slower or faster than the
 *   page, and stacked sheets settle back as the next one slides over. These
 *   follow a softened copy of the scroll position, so they glide to a stop,
 *   while the page itself always scrolls exactly as the visitor asks.
 */
// How far each part of a sheet still has to travel when the sheet first shows.
const PARTS = [
  [".sheet-copy", 70],
  [".permit", 130],
  [".launch", 150],
  [".rampart", 90],
  [".harbour-village", 90],
  [".harbour-tower", 160],
] as const;

const clamp = (value: number) => Math.min(1, Math.max(0, value));

export function CloudMotion() {
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const root = document.querySelector<HTMLElement>(".cloud")!;

    const arrivals = [...root.querySelectorAll<HTMLElement>("[data-in]")];
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { isIntersecting, target } of entries) {
          if (!isIntersecting) continue;
          (target as HTMLElement).dataset.in = "seen";
          observer.unobserve(target);
        }
      },
      { threshold: 0.15, rootMargin: "0px 0px -8% 0px" },
    );
    for (const element of arrivals) {
      // Whatever is already on or above the screen stays put.
      if (element.getBoundingClientRect().top < window.innerHeight * 0.9)
        element.dataset.in = "seen";
      else observer.observe(element);
    }
    root.dataset.motion = "on";

    // Looping scenery rests while its section is off the screen.
    const rest = new IntersectionObserver(
      (entries) => {
        for (const { isIntersecting, target } of entries) {
          (target as HTMLElement).dataset.away = String(!isIntersecting);
        }
      },
      { rootMargin: "120px 0px" },
    );
    for (const section of root.querySelectorAll("main > section")) rest.observe(section);

    // Unpack the artwork ahead of time, so scrolling never waits for a picture.
    const idle = window.setTimeout(() => {
      const pictures = new Set<string>();
      for (const piece of root.querySelectorAll("i")) {
        const url = getComputedStyle(piece).backgroundImage.match(/url\("([^"]+)"\)/)?.[1];
        if (url) pictures.add(url);
      }
      for (const url of pictures) {
        const picture = new Image();
        picture.src = url;
        picture.decode().catch(() => {});
      }
    }, 600);

    const hero = root.querySelector<HTMLElement>(".cloud-hero")!;
    const stack = root.querySelector<HTMLElement>(".cloud-steps")!;
    const sheets = [...stack.querySelectorAll<HTMLElement>(".sheet")].map((element) => ({
      element,
      shade: element.querySelector<HTMLElement>(".sheet-shade")!,
      parts: PARTS.flatMap(([selector, distance]) =>
        [...element.querySelectorAll<HTMLElement>(selector)].map((part) => ({ part, distance })),
      ),
      enter: -1,
      covered: -1,
    }));
    const pieces = [...root.querySelectorAll<HTMLElement>("[data-drift]")].map((element) => ({
      element,
      factor: Number(element.dataset.drift),
      opening: hero.contains(element),
      section: element.closest("section")!,
      top: 0,
      height: 0,
    }));
    let sheetTops: number[] = [];
    let view = window.innerHeight;
    let soft = window.scrollY;
    let pointer = 0;
    let softPointer = 0;
    let frame = 0;

    function measure() {
      view = window.innerHeight;
      for (const piece of pieces) {
        piece.top = piece.section.offsetTop;
        piece.height = piece.section.offsetHeight;
      }
      // Sticky sheets report where they stick, so add up their heights instead.
      let top = stack.offsetTop + parseFloat(getComputedStyle(stack).paddingTop);
      sheetTops = sheets.map(({ element }) => {
        const start = top;
        top += element.offsetHeight;
        return start;
      });
      schedule();
    }

    function draw() {
      frame = 0;
      const target = window.scrollY;
      soft += (target - soft) * 0.16;
      softPointer += (pointer - softPointer) * 0.08;
      const settled = Math.abs(target - soft) < 0.3 && Math.abs(pointer - softPointer) < 0.002;
      if (settled) soft = target;
      // The slow drifting of the scenery holds still while the page moves.
      const moving = String(Math.abs(target - soft) > 2);
      if (root.dataset.moving !== moving) root.dataset.moving = moving;

      for (const { element, factor, opening, top, height } of pieces) {
        if (soft + view < top - 200 || soft > top + height + 200) continue;
        // The opening rests as drawn at the top of the page; later scenes rest
        // as drawn once their section fills the screen.
        const y = opening ? soft * factor : (soft - Math.max(top, top + height - view)) * factor;
        const x = opening ? -softPointer * factor * 46 : 0;
        // Whole pixels keep the artwork crisp.
        element.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
      }

      sheets.forEach((sheet, i) => {
        // Style only what moves, and only when it moves: a variable on the
        // sheet would make the browser restyle everything inside it.
        const enter = clamp((soft + view - sheetTops[i]) / view);
        if (enter !== sheet.enter) {
          sheet.enter = enter;
          for (const { part, distance } of sheet.parts) {
            part.style.translate = `0 ${((1 - enter) * distance).toFixed(1)}px`;
          }
        }
        if (i === sheets.length - 1) return;
        const covered = clamp((soft + view - sheetTops[i + 1]) / view);
        if (covered !== sheet.covered) {
          sheet.covered = covered;
          sheet.element.style.scale = (1 - 0.07 * covered).toFixed(4);
          sheet.shade.style.opacity = (0.5 * covered).toFixed(3);
        }
      });
      if (!settled) schedule();
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(draw);
    }
    const track = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || window.scrollY > view) return;
      pointer = event.clientX / window.innerWidth - 0.5;
      schedule();
    };

    const resize = new ResizeObserver(measure);
    resize.observe(root);
    measure();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measure);
    window.addEventListener("pointermove", track, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(idle);
      observer.disconnect();
      rest.disconnect();
      resize.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measure);
      window.removeEventListener("pointermove", track);
      delete root.dataset.motion;
      delete root.dataset.moving;
      for (const { element } of pieces) element.style.removeProperty("translate");
      for (const { element, shade, parts } of sheets) {
        element.style.removeProperty("scale");
        shade.style.removeProperty("opacity");
        for (const { part } of parts) part.style.removeProperty("translate");
      }
    };
  }, []);
  return null;
}
