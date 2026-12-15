"use client";

import { useEffect, useId, useRef, type ComponentPropsWithoutRef } from "react";
import { lineGlyphs } from "@/vendor/kubai-line/glyphs";
import { attach } from "@/vendor/kubai-line/motion.mjs";

type IconProps = ComponentPropsWithoutRef<"svg"> & {
  size?: number;
  animated?: boolean;
};

function createIcon(name: keyof typeof lineGlyphs) {
  const { glyph, markup, effect } = lineGlyphs[name];

  function LineIcon({ size = 24, animated = true, className, ...props }: IconProps) {
    const svg = useRef<SVGSVGElement>(null);
    const id = useId();

    useEffect(() => {
      const element = svg.current;
      const control = element?.closest("button, a[href]");
      if (!animated || !element || !control) return;

      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
      const events = new AbortController();
      const options = { signal: events.signal };
      let animation: ReturnType<typeof attach> | undefined;
      let hovered = false;
      let focused = false;
      let active = false;

      function syncMotion() {
        const next =
          (hovered || focused) && !reducedMotion.matches && !control?.matches(":disabled");
        if (active === next) return;
        active = next;
        if (active && element) animation ??= attach(element, effect);
        animation?.hover(active);
      }

      control.addEventListener(
        "pointerenter",
        (event) => {
          if (!(event instanceof PointerEvent) || event.pointerType === "touch") return;
          hovered = true;
          syncMotion();
        },
        options,
      );
      control.addEventListener(
        "pointerleave",
        () => {
          hovered = false;
          syncMotion();
        },
        options,
      );
      control.addEventListener(
        "focus",
        () => {
          focused = control.matches(":focus-visible");
          syncMotion();
        },
        options,
      );
      control.addEventListener(
        "blur",
        () => {
          focused = false;
          syncMotion();
        },
        options,
      );
      reducedMotion.addEventListener(
        "change",
        () => {
          animation?.hover(false);
          animation = undefined;
          active = false;
          syncMotion();
        },
        options,
      );

      return () => {
        events.abort();
        animation?.hover(false);
      };
    }, [animated]);

    return (
      <svg
        ref={svg}
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-hidden="true"
        focusable="false"
        {...props}
        className={className ? `line-icon ${className}` : "line-icon"}
        data-line-icon={glyph}
        data-variant="outline"
        data-s="2"
        dangerouslySetInnerHTML={{ __html: markup.replaceAll("ICON_ID", `line-${id}`) }}
      />
    );
  }

  LineIcon.displayName = `LineIcon(${name})`;
  return LineIcon;
}

export const ArrowDownToLine = createIcon("ArrowDownToLine");
export const ArrowLeft = createIcon("ArrowLeft");
export const ArrowRight = createIcon("ArrowRight");
export const ArrowUp = createIcon("ArrowUp");
export const ArrowUpRight = createIcon("ArrowUpRight");
export const Box = createIcon("Box");
export const Cable = createIcon("Cable");
export const CalendarDays = createIcon("CalendarDays");
export const Check = createIcon("Check");
export const CheckCircle2 = createIcon("CheckCircle2");
export const CirclePlay = createIcon("CirclePlay");
export const Clock3 = createIcon("Clock3");
export const Code2 = createIcon("Code2");
export const Copy = createIcon("Copy");
export const Database = createIcon("Database");
export const Expand = createIcon("Expand");
export const GitBranch = createIcon("GitBranch");
export const GitPullRequest = createIcon("GitPullRequest");
export const Globe = createIcon("Globe");
export const Info = createIcon("Info");
export const KeyRound = createIcon("KeyRound");
export const Laptop = createIcon("Laptop");
export const LayoutPanelLeft = createIcon("LayoutPanelLeft");
export const Lock = createIcon("Lock");
export const Menu = createIcon("Menu");
export const MessagesSquare = createIcon("MessagesSquare");
export const Monitor = createIcon("Monitor");
export const Moon = createIcon("Moon");
export const Pause = createIcon("Pause");
export const Play = createIcon("Play");
export const RadioTower = createIcon("RadioTower");
export const RotateCcw = createIcon("RotateCcw");
export const ShieldCheck = createIcon("ShieldCheck");
export const Star = createIcon("Star");
export const Sun = createIcon("Sun");
export const Terminal = createIcon("Terminal");
export const X = createIcon("X");
export const ZoomIn = createIcon("ZoomIn");
export const ZoomOut = createIcon("ZoomOut");
