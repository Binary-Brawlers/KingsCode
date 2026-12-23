"use client";

import { ArrowDownToLine, Menu, Moon, Sun, X } from "./LineIcons";
import { useEffect, useRef, useState } from "react";
import { headerAfter, headerStart, type HeaderPlace } from "@/lib/header";
import { GITHUB_REPO_URL } from "@/lib/kingscode-data";
import { GitHubMark, KingsCodeLogo } from "./KingsCodeMark";
import { StarsBadge } from "./StarsProvider";
import { useSiteTheme } from "./ThemeProvider";

/** Pages only. Links to sections of a page live in the footer. */
const pages = [
  ["home", "/", "Desktop"],
  ["cloud", "/cloud", "Cloud"],
] as const;

export function Navbar({ page = "home" }: { page?: "home" | "cloud" }) {
  const home = page === "home" ? "" : "/";
  const { theme, toggleTheme } = useSiteTheme();
  const [bar, setBar] = useState<{ shown: boolean; place: HeaderPlace; ink?: string }>({
    shown: true,
    place: "start",
  });
  const [open, setOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLElement>(null);

  // Dismiss the mobile menu on an outside press. Pointer events (unlike blur)
  // fire before the click lands, so taps inside the menu are never swallowed,
  // and they fire reliably in Safari and Firefox where taps do not move focus.
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !header.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  // The scenes (marked with data-bar) keep their top free, so the header sits
  // on their sky. See lib/header.ts for when it shows.
  useEffect(() => {
    let scenes: { stage: HTMLElement; from: number; to: number }[] = [];
    let state = headerStart(window.scrollY);
    let pause: number | undefined;

    function measure() {
      // Looked up again each time: a scene can be replaced, as when motion is turned off.
      const stages = [...document.querySelectorAll<HTMLElement>("[data-bar]")];
      repainted.disconnect();
      for (const stage of stages) repainted.observe(stage, { attributeFilter: ["data-bar"] });
      scenes = stages.map((stage) => {
        const track = stage.parentElement!;
        const from = track.getBoundingClientRect().top + window.scrollY;
        return { stage, from, to: from + track.offsetHeight - stage.offsetHeight };
      });
      update();
    }
    function update() {
      const y = window.scrollY;
      const scene = scenes.find(({ from, to }) => to > from && y >= from - 1 && y <= to + 1);
      state = headerAfter(state, y, !!scene);
      show(scene?.stage);
      window.clearTimeout(pause);
      if (state.shown && state.place === "text") pause = window.setTimeout(leave, 1400);
    }
    function show(stage?: HTMLElement) {
      const { shown, place } = state;
      const ink = place === "scene" ? stage?.dataset.bar : undefined;
      setBar((last) =>
        last.shown === shown && last.place === place && last.ink === ink
          ? last
          : { shown, place, ink },
      );
    }
    function leave() {
      // Not while it is in use.
      if (header.current?.matches(":hover, :has(:focus-visible), .open")) {
        pause = window.setTimeout(leave, 1400);
        return;
      }
      state = { ...state, shown: false, up: 0 };
      show();
    }
    const repainted = new MutationObserver(update);
    const resized = new ResizeObserver(measure);
    resized.observe(document.body);
    measure();
    window.addEventListener("scroll", update, { passive: true });
    return () => {
      window.clearTimeout(pause);
      resized.disconnect();
      repainted.disconnect();
      window.removeEventListener("scroll", update);
    };
  }, []);

  const shown = bar.shown || open;
  useEffect(() => {
    document.documentElement.toggleAttribute("data-bar-shown", shown && bar.place === "scene");
  }, [shown, bar.place]);

  return (
    <>
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <header
        ref={header}
        className={`site-header ${bar.place} ${open ? "open" : ""} ${shown ? "" : "tucked"}`}
        data-ink={open ? undefined : bar.ink}
        onKeyDown={(e) => {
          if (open && e.key === "Escape") {
            setOpen(false);
            menuButton.current?.focus();
          }
        }}
      >
        <nav
          aria-label="Main"
          className="site-nav"
          onClick={(e) => {
            const link = e.target instanceof Element ? e.target.closest("a") : null;
            if (!link) return;
            setOpen(false);
            if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
            const hash = link.getAttribute("href");
            if (!hash?.startsWith("#") || hash.length === 1) return;
            const section = document.getElementById(hash.slice(1));
            const destination = section?.querySelector<HTMLElement>("h2, h1") ?? section;
            if (destination) {
              destination.tabIndex = -1;
              requestAnimationFrame(() => destination.focus({ preventScroll: true }));
            }
          }}
        >
          <a href={home || "#"} className="wordmark">
            <KingsCodeLogo />
          </a>
          <div className="nav-actions">
            <button
              type="button"
              className="icon-button"
              data-reaction={theme === "light" ? "Night" : "Day"}
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
            >
              {theme === "light" ? <Moon size={18} /> : <Sun size={19} />}
            </button>
            <a
              href={GITHUB_REPO_URL}
              className="nav-github"
              aria-label="KingsCode on GitHub"
              target="_blank"
              rel="noreferrer"
            >
              <GitHubMark className="size-[19px]" />
              <StarsBadge starClassName="opacity-65" />
            </a>
            <a href={`${home}#download`} className="button nav-download">
              Download <ArrowDownToLine size={15} />
            </a>
            <button
              type="button"
              ref={menuButton}
              aria-label={open ? "Close menu" : "Open menu"}
              aria-expanded={open}
              aria-controls="nav-links"
              onClick={() => setOpen(!open)}
              className="icon-button lg:hidden"
            >
              {open ? <X size={21} /> : <Menu size={21} />}
            </button>
          </div>
          <div id="nav-links" className={`nav-links ${open ? "open" : ""}`}>
            {pages.map(([id, href, label]) => (
              <a key={id} href={href} aria-current={page === id ? "page" : undefined}>
                {label}
              </a>
            ))}
            <a
              href={GITHUB_REPO_URL}
              className="flex items-center gap-2 sm:hidden"
              target="_blank"
              rel="noreferrer"
            >
              <GitHubMark /> GitHub <StarsBadge />
            </a>
          </div>
        </nav>
      </header>
    </>
  );
}
