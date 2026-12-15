"use client";

import { ArrowUpRight } from "./LineIcons";
import { useEffect, useRef, useState } from "react";
import { ARCHITECTURE_CRATES, GITHUB_REPO_URL } from "@/lib/kingscode-data";
import { GitHubMark, KingsCodeCrown } from "./KingsCodeMark";
import type { Reaction } from "./KingsBot";

/*
 * Architecture as an exploded technical drawing: the six layers behind a
 * thread start stacked tight and pull apart as the section scrolls into view
 * (CSS reads --explode, 0–1). Each plate has a leader line to its crate.
 */

const REACTIONS: readonly Reaction[] = ["Platform", "Idea", "Relay", "Storage", "Branch", "Shell"];

// One fact per layer, from each crate's Cargo.toml description.
const TECH: Record<string, string> = {
  desktop: "Tauri v2",
  daemon: "Axum · WebSocket RPC",
  agents: "ACP runtime",
  core: "SQLite · event bus",
  git: "Managed worktrees",
  pty: "PTY · credit flow",
};

const MORE_CRATES = ["browser", "protocol", "env", "usage", "ssh"] as const;

/* Drawing geometry, in viewBox units. */
const VIEW = { w: 900, h: 760 };
const CX = 450;
const HALF_W = 150;
const HALF_H = 75;
const THICK = 16;
const TOP = 150;
const COMPACT = 30;
const EXTRA = 70;

const face = `M${-HALF_W} 0 L0 ${-HALF_H} L${HALF_W} 0 L0 ${HALF_H} Z`;
const side = `M${-HALF_W} 0 L0 ${HALF_H} L${HALF_W} 0 L${HALF_W} ${THICK} L0 ${HALF_H + THICK} L${-HALF_W} ${THICK} Z`;
const ridge = `M${-HALF_W} 0 L0 ${HALF_H} L${HALF_W} 0`;
// Fine traces on the top face, like a circuit plate.
const traces = [0.35, 0.7].flatMap((t) => [
  `M${-HALF_W * (1 - t)} ${-HALF_H * t} L${HALF_W * t} ${HALF_H * (1 - t)}`,
  `M${HALF_W * (1 - t)} ${-HALF_H * t} L${-HALF_W * t} ${HALF_H * (1 - t)}`,
]).join(" ");

const plateY = (i: number) => TOP + i * COMPACT;
const pct = (value: number, of: number) => `${((value / of) * 100).toFixed(3)}%`;

export function ArchitectureSection() {
  const drawing = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);

  // Pull the plates apart as the drawing scrolls into view.
  useEffect(() => {
    const element = drawing.current!;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    const update = () => {
      frame = 0;
      if (media.matches) {
        element.style.setProperty("--explode", "1");
        element.dataset.labelsVisible = "true";
        return;
      }
      const rect = element.getBoundingClientRect();
      const progress = (window.innerHeight * 0.9 - rect.top) / (rect.height * 0.75);
      element.style.setProperty("--explode", Math.min(1, Math.max(0, progress)).toFixed(4));
      element.dataset.labelsVisible = String(progress >= 0.95);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    media.addEventListener("change", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      media.removeEventListener("change", schedule);
    };
  }, []);

  const crate = ARCHITECTURE_CRATES[active];
  function selectLayer(index: number) {
    setActive(index);
    if (window.matchMedia("(width < 64rem)").matches) {
      requestAnimationFrame(() => {
        const panel = detail.current;
        if (panel && panel.getBoundingClientRect().bottom > window.innerHeight) {
          panel.scrollIntoView({ block: "nearest", behavior: "instant" });
        }
      });
    }
  }

  return (
    <section id="architecture" className="block-section architecture">
      <div className="wrap blueprint">
        <div className="blueprint-copy">
          <h2>Built as a local Rust stack.</h2>
          <p className="blueprint-lede">
            Everything behind a thread runs on your machine, from the desktop window down to the
            shell that runs your commands.
          </p>

        </div>

        <div className="blueprint-visual" ref={drawing}>
          <div className="blueprint-drawing" style={{ aspectRatio: `${VIEW.w} / ${VIEW.h}` }}>
            <svg viewBox={`0 0 ${VIEW.w} ${VIEW.h}`} aria-hidden="true">
              {/* Draw bottom-up so each plate covers the one beneath it. */}
              {ARCHITECTURE_CRATES.map((item, i) => {
                const right = i % 2 === 0;
                const y = plateY(i);
                const leaderEnd = right ? 664 - CX : 236 - CX;
                const corner = right ? HALF_W : -HALF_W;
                return (
                  <g key={item.id} className="plate" data-active={i === active}
                    style={{ transform: `translate(${CX}px, ${y}px) translateY(calc(var(--explode, 0) * ${i * EXTRA}px))` }}
                    onClick={() => selectLayer(i)}>
                    <path className="plate-side" d={side} />
                    <path className="plate-face" d={face} />
                    <path className="plate-traces" d={traces} />
                    <path className="plate-ridge" d={ridge} />
                    {i === 0 && (
                      <g transform="scale(1 0.5) rotate(-45)">
                        <KingsCodeCrown x="-46" y="-24" width="92" height="48" className="plate-crown" />
                      </g>
                    )}
                    <path className="leader" d={`M${corner} 0 H${leaderEnd}`} />
                    <circle className="leader-dot" cx={corner} cy={0} r={3.5} />
                  </g>
                );
              }).reverse()}
            </svg>
          </div>
          <div className="blueprint-callouts" role="group" aria-label="Architecture layers">
            {ARCHITECTURE_CRATES.map((item, i) => {
              const right = i % 2 === 0;
              const y = pct(plateY(i), VIEW.h);
              const drop = pct(i * EXTRA, VIEW.h);
              return (
                <button type="button" key={item.id} className="callout" data-side={right ? "right" : "left"}
                  aria-pressed={i === active} aria-controls="architecture-detail" data-reaction={REACTIONS[i]}
                  onClick={() => selectLayer(i)}
                  style={{
                    top: `calc(${y} + var(--explode, 0) * ${drop})`,
                    ...(right ? { left: pct(670, VIEW.w) } : { right: pct(VIEW.w - 230, VIEW.w) }),
                  }}>
                  <span className="path">{item.path}</span>
                  <span className="title">{item.title}</span>
                  <span className="tech">{TECH[item.id]}</span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="blueprint-info">
          <div ref={detail} className="blueprint-detail" aria-live="polite" id="architecture-detail">
            <h3>{crate.title}</h3>
            <p>{crate.detail}</p>
            <a className="text-link" href={`${GITHUB_REPO_URL}/tree/main/${crate.path}`}>
              <GitHubMark /> {crate.path} <ArrowUpRight size={14} />
            </a>
          </div>

          <p className="blueprint-more">
            Also in the workspace:{" "}
            {MORE_CRATES.map((id, i) => (
              <span key={id}>
                <a href={`${GITHUB_REPO_URL}/tree/main/crates/${id}`}>{id}</a>
                {i < MORE_CRATES.length - 1 ? ", " : "."}
              </span>
            ))}
          </p>
        </div>
      </div>
    </section>
  );
}
