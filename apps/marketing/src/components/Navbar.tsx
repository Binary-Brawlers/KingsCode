"use client";

import { ArrowDownToLine, Menu, Moon, Sun, X } from "./LineIcons";
import { useEffect, useRef, useState } from "react";
import { GITHUB_REPO_URL } from "@/lib/kingscode-data";
import { GitHubMark, KingsCodeCrown } from "./KingsCodeMark";
import { StarsBadge } from "./StarsProvider";
import { useSiteTheme } from "./ThemeProvider";

const links = [
  ["interface", "Workspace"],
  ["bots", "Bots"],
  ["workflows", "Features"],
  ["agents", "Agents"],
  ["architecture", "Architecture"],
];

export function Navbar() {
  const { theme, toggleTheme } = useSiteTheme();
  const [scrolled, setScrolled] = useState(false);
  // Tuck the bar away while reading down the page; any upward scroll brings it back.
  const [tucked, setTucked] = useState(false);
  const [active, setActive] = useState("");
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

  useEffect(() => {
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const next = y > 32;
      setScrolled((prev) => (prev === next ? prev : next));
      const delta = y - lastY;
      if (Math.abs(delta) > 6 || y <= 120) {
        const hide = y > 120 && delta > 0;
        setTucked((prev) => (prev === hide ? prev : hide));
        lastY = y;
      }
      if (!next) setActive((prev) => (prev === "" ? prev : ""));
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });

    const sectionIds = [...links.map(([id]) => id), "download"];
    const elements = sectionIds
      .map((id) => document.getElementById(id))
      .filter((element): element is HTMLElement => element !== null);
    const visible = new Set<string>();
    let observer: IntersectionObserver;
    const observeSections = () => {
      observer?.disconnect();
      visible.clear();
      const height = window.innerHeight;
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) visible.add(entry.target.id);
            else visible.delete(entry.target.id);
          }
          const current = window.scrollY > 32 ? sectionIds.findLast((id) => visible.has(id)) : "";
          setActive(current ?? "");
        },
        { rootMargin: `-${Math.round(height * 0.35)}px 0px -${Math.round(height * 0.6)}px 0px` },
      );
      for (const element of elements) observer.observe(element);
    };
    observeSections();
    window.addEventListener("resize", observeSections);

    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", observeSections);
      observer.disconnect();
    };
  }, []);

  return (
    <>
    <a href="#main-content" className="skip-link">Skip to main content</a>
    <header
      ref={header}
      className={`site-header ${scrolled || open ? "solid" : ""} ${tucked && !open ? "tucked" : ""}`}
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
        <a href="#" className="wordmark">
          <KingsCodeCrown tone="brand" aria-hidden="true" /> KingsCode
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
          <a href="#download" className="button nav-download" aria-current={active === "download" ? "location" : undefined}>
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
          {links.map(([id, label]) => (
            <a key={id} href={`#${id}`} aria-current={active === id ? "location" : undefined}>
              {label}
            </a>
          ))}
          <a href={GITHUB_REPO_URL} className="flex items-center gap-2 sm:hidden" target="_blank" rel="noreferrer">
            <GitHubMark /> GitHub <StarsBadge />
          </a>
        </div>
      </nav>
    </header>
    </>
  );
}
