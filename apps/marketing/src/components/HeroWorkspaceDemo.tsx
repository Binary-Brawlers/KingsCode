"use client";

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
} from "lucide-react";
import Image from "next/image";
import { useState, type RefObject } from "react";

const views = [
  {
    id: "workspace-dark",
    icon: LayoutPanelLeft,
    label: "Workspace",
    title: "Review changes as they happen",
    caption:
      "Pick a thread on the left to see the conversation and its live Git diff together. Each task can have its own worktree.",
    alt: "KingsCode project sidebar, Claude thread and a Rust diff side by side",
  },
  {
    id: "approval-dark",
    icon: ShieldCheck,
    label: "Approvals",
    title: "Choose what your agent can run",
    caption:
      "In Supervised mode, read the command before it runs. Approve it once, decline it, or save a rule for this project.",
    alt: "A shell command waiting for approval in a supervised KingsCode thread",
  },
  {
    id: "terminal-dark",
    icon: Terminal,
    label: "Terminal",
    title: "Test the patch in place",
    caption:
      "Open a shell in the thread’s working directory to run tests or start a dev server. Preview the result before opening a pull request.",
    alt: "The embedded terminal open below the KingsCode chat composer",
  },
  {
    id: "workspace-light",
    icon: Sun,
    label: "Light mode",
    title: "Make it feel like your editor",
    caption:
      "Switch between light and dark or import a theme from VS Code or Open VSX. Your thread and diff stay right where you left them.",
    alt: "The KingsCode workspace and diff panel in the light theme",
  },
];

export function HeroWorkspaceDemo({ tour }: { tour: RefObject<HTMLDialogElement | null> }) {
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState(false);
  const view = views[index];

  function step(direction: number) {
    setZoom(false);
    setIndex((index + direction + views.length) % views.length);
  }

  const screenshot = (
    <Image
      src={`/screenshots/${view.id}.png`}
      alt={view.alt}
      width={2880}
      height={1800}
      loading="lazy"
    />
  );

  return (
    <section id="interface" className="workspace block-section">
      <div className="wrap">
        <div className="intro">
          <span className="eyebrow">Workspace</span>
          <h2>Review changes in context.</h2>
        </div>
        <div className="gallery">
          <div className="workspace-switcher" role="group" aria-label="Workspace screenshots">
            {views.map(({ id, label, icon: Icon, caption }, i) => (
              <button type="button" key={id} aria-pressed={index === i} onClick={() => setIndex(i)}>
                <Icon size={18} />
                <span>{label}</span>
                {index === i && <small>{caption}</small>}
              </button>
            ))}
          </div>
          <button
            className="window"
            type="button"
            aria-label="Expand workspace preview"
            onClick={() => tour.current?.showModal()}
          >
            {screenshot}
            <span>
              <Expand size={16} />
            </span>
          </button>
        </div>
      </div>
      <dialog
        className="tour"
        ref={tour}
        aria-labelledby="tour-title"
        onClose={() => setZoom(false)}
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
              KingsCode / 0{index + 1} of 0{views.length}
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
          <div
            key={view.id}
            className={`tour-image ${zoom ? "zoom" : ""}`}
            tabIndex={zoom ? 0 : undefined}
          >
            {screenshot}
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
        </div>
      </dialog>
    </section>
  );
}
