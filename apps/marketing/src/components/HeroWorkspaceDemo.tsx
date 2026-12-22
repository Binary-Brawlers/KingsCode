"use client";

import { motion, type MotionStyle, type MotionValue } from "framer-motion";
import {
  ArrowLeft,
  ArrowRight,
  Expand,
  LayoutPanelLeft,
  ShieldCheck,
  Sun,
  Terminal,
  X,
  ZoomIn,
  ZoomOut,
} from "./LineIcons";
import { useState, type RefObject } from "react";

const views = [
  {
    id: "workspace-dark",
    icon: LayoutPanelLeft,
    label: "Workspace",
    reaction: "Inspect",
    title: "Review changes as they happen",
    caption:
      "Pick a thread on the left to see the conversation and its live Git diff together. Each task can have its own worktree.",
    alt: "KingsCode project sidebar, Claude thread and a Rust diff side by side",
  },
  {
    id: "approval-dark",
    icon: ShieldCheck,
    label: "Approvals",
    reaction: "Permission",
    title: "Choose what your agent can run",
    caption:
      "In Supervised mode, read the command before it runs. Approve it once, decline it, or save a rule for this project.",
    alt: "A shell command waiting for approval in a supervised KingsCode thread",
  },
  {
    id: "terminal-dark",
    icon: Terminal,
    label: "Terminal",
    reaction: "Shell",
    title: "Test the patch in place",
    caption:
      "Open a shell in the thread’s working directory to run tests or start a dev server. Preview the result before opening a pull request.",
    alt: "The embedded terminal open below the KingsCode chat composer",
  },
  {
    id: "workspace-light",
    icon: Sun,
    label: "Light mode",
    reaction: "Day",
    title: "Make it feel like your editor",
    caption:
      "Switch between light and dark or import a theme from VS Code or Open VSX. Your thread and diff stay right where you left them.",
    alt: "The KingsCode workspace and diff panel in the light theme",
  },
];

export function HeroWorkspaceDemo({
  tour,
  tourOpen,
  onOpenTour,
  onCloseTour,
  windowScale,
}: {
  tour: RefObject<HTMLDialogElement | null>;
  tourOpen: boolean;
  onOpenTour: () => void;
  onCloseTour: () => void;
  windowScale: MotionValue<number>;
}) {
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState(false);
  const view = views[index];

  function step(direction: number) {
    setZoom(false);
    setIndex((index + direction + views.length) % views.length);
  }

  // Lossless WebP. Phones get a close crop at a readable size instead of the
  // whole desktop window; the dialog always shows the full screenshot.
  const screenshot = (crop: boolean) => (
    <picture key={view.id}>
      {crop && (
        <source media="(width < 48rem)" srcSet={`/screenshots/${view.id}-mobile.webp`} width={860} height={800} />
      )}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={`/screenshots/${view.id}.webp`} alt={view.alt} width={2880} height={1800} decoding="async" />
    </picture>
  );

  return (
    <figure id="interface" className="workspace">
      <motion.div className="workspace-preview" style={{ "--workspace-scale": windowScale } as MotionStyle}>
        <button
          className="window"
          type="button"
          aria-label="Expand workspace preview"
          onClick={onOpenTour}
        >
          <span className="window-expand" aria-hidden="true">
            <Expand size={14} />
          </span>
          {screenshot(true)}
        </button>
      </motion.div>
      <figcaption className="workspace-switcher" aria-label="Workspace screenshots">
        {views.map(({ id, label, reaction, icon: Icon }, i) => (
          <button type="button" key={id} data-reaction={reaction} aria-pressed={index === i} onClick={() => setIndex(i)}>
            <Icon size={16} />
            {label}
          </button>
        ))}
      </figcaption>
      <dialog
        className="tour"
        ref={tour}
        aria-labelledby="tour-title"
        onClose={() => {
          setZoom(false);
          onCloseTour();
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) tour.current?.close();
        }}
        onKeyDown={(e) => {
          if (zoom) return;
          if (e.key === "ArrowLeft") step(-1);
          if (e.key === "ArrowRight") step(1);
        }}
      >
        <div className="tour-body">
          <div className="flex items-center gap-2">
            <span className="mr-auto font-mono text-xs">
              {index + 1} of {views.length}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label={zoom ? "Zoom out" : "Zoom in"}
              onClick={() => setZoom(!zoom)}
            >
              {zoom ? <ZoomOut size={19} /> : <ZoomIn size={19} />}
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Close tour"
              onClick={() => tour.current?.close()}
            >
              <X size={20} />
            </button>
          </div>
          <div className="tour-info">
            <div aria-live="polite">
              <h2 id="tour-title">{view.title}</h2>
              <p>{view.caption}</p>
            </div>
            <div className="flex gap-2">
              <button
                className="icon-button"
                type="button"
                aria-label="Previous screenshot"
                onClick={() => step(-1)}
              >
                <ArrowLeft size={20} />
              </button>
              <button
                className="icon-button"
                type="button"
                aria-label="Next screenshot"
                onClick={() => step(1)}
              >
                <ArrowRight size={20} />
              </button>
            </div>
          </div>
          <div
            key={view.id}
            className={`tour-image ${zoom ? "zoom" : ""}`}
            tabIndex={zoom ? 0 : undefined}
          >
            {tourOpen ? screenshot(false) : null}
          </div>
        </div>
      </dialog>
    </figure>
  );
}
