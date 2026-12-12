"use client";

import { useMotionValueEvent, useScroll } from "framer-motion";
import { ArrowDownToLine, Menu, Moon, Sun, X } from "lucide-react";
import { useRef, useState } from "react";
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
  const { scrollY } = useScroll();
  const [scrolled, setScrolled] = useState(false);
  const [active, setActive] = useState("");
  const [open, setOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);

  useMotionValueEvent(scrollY, "change", (y) => {
    setScrolled(y > 32);
    const sections = [...links, ["download"]];
    const current = sections.findLast(
      ([id]) =>
        (document.getElementById(id)?.getBoundingClientRect().top ?? Infinity) <=
        innerHeight * 0.35,
    );
    setActive(current?.[0] ?? "");
  });

  return (
    <header
      className={`site-header ${scrolled || open ? "solid" : ""}`}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          setOpen(false);
          menuButton.current?.focus();
        }
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <nav
        aria-label="Main"
        className="site-nav"
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest("a")) setOpen(false);
        }}
      >
        <a href="#" className="wordmark">
          <KingsCodeCrown tone="brand" aria-hidden="true" /> KingsCode
        </a>
        <div className="nav-actions">
          <button
            type="button"
            className="icon-button"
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
          <a href="#download" className="button nav-download">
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
          <a href={GITHUB_REPO_URL} className="flex items-center gap-2 sm:hidden">
            <GitHubMark /> GitHub <StarsBadge />
          </a>
        </div>
      </nav>
    </header>
  );
}
