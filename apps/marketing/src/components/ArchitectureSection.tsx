"use client";

import { ArrowUpRight, Box, Cable, Database, GitBranch, Monitor, Terminal } from "./LineIcons";
import { useState } from "react";
import { ARCHITECTURE_CRATES, GITHUB_REPO_URL } from "@/lib/kingscode-data";
import { GitHubMark, KingsCodeCrown } from "./KingsCodeMark";

const icons = [Monitor, Box, Cable, Database, GitBranch, Terminal];
const layerReactions = ["Platform", "Idea", "Relay", "Storage", "Branch", "Shell"];
const top = (index: number) => 92 + index * 60;
const entranceDelay = (index: number) => (ARCHITECTURE_CRATES.length - 1 - index) * 185;
const plate =
  "M-143 -9 L-17 -72 Q0 -80 17 -72 L143 -9 Q161 0 143 9 L17 72 Q0 80 -17 72 L-143 9 Q-161 0 -143 -9Z";

function LayerStack({ active, onSelect }: { active: number; onSelect: (index: number) => void }) {
  return (
    <div className="stack" role="group" aria-label="Explore the architecture">
      <svg viewBox="0 0 560 500" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="glass" x2="0.5" y2="1">
            <stop stopColor="#c8e1ff" />
            <stop offset="1" stopColor="#eff7ff" />
          </linearGradient>
          <linearGradient id="cobalt" x2="0.22" y2="1">
            <stop stopColor="#75d8ff" />
            <stop offset="1" stopColor="#1553ff" />
          </linearGradient>
          <linearGradient id="rim">
            <stop stopColor="#a2c9f8" />
            <stop offset=".49" stopColor="#d7e9ff" />
            <stop offset=".52" stopColor="#82aff5" />
            <stop offset="1" stopColor="#a7d8fa" />
          </linearGradient>
          <pattern id="traces" width="48" height="24" patternUnits="userSpaceOnUse">
            <path stroke="currentColor" strokeWidth=".9" d="M0 0 24 12 48 0 M0 24 24 12 48 24" />
            <circle r="1.7" fill="currentColor" cx="24" cy="12" />
          </pattern>
        </defs>
        <path d="M54 87V402M293 87V402M174 87V460" stroke="#74adff" strokeDasharray="4 4" />
        {ARCHITECTURE_CRATES.map(({ id }, i) => {
          const selected = active === i;
          return (
            <g
              key={id}
              transform={`translate(174 ${top(i)})`}
              style={{ animationDelay: entranceDelay(i) + "ms" }}
              className={selected ? "layer selected" : "layer"}
            >
              <g data-reaction={layerReactions[i]} className="slab" onClick={() => onSelect(i)}>
                <path
                  d={plate}
                  transform="translate(0 11)"
                  fill={selected ? "#1346e5" : "url(#rim)"}
                />
                <path d="M-152 0v11L0 85l152-74V0Z" fill={selected ? "#1346e5" : "url(#rim)"} />
                <path
                  d={plate}
                  fill={selected ? "url(#cobalt)" : "url(#glass)"}
                  stroke="white"
                  strokeWidth="2"
                />
                <path d={plate} fill="url(#traces)" opacity=".25" />
                <path d={plate} transform="scale(.89)" stroke="currentColor" />
                <path
                  d="M-101 36l16 8m7 3.5 6 3m182-19 -5 2.5m-6 3 -5 2.5m-6 3 -5 2.5"
                  stroke="white"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
                {i === 0 && (
                  <g aria-hidden="true">
                    <g
                      transform="translate(0 3) scale(1 0.5) rotate(-45)"
                      color={selected ? "#0b31b5" : "#ffffff"}
                      opacity={selected ? 0.55 : 0.75}
                    >
                      <KingsCodeCrown x="-68" y="-36" width="136" height="72" />
                    </g>
                    <g
                      transform="scale(1 0.5) rotate(-45)"
                      color={selected ? "#ffffff" : "#5a90ec"}
                      opacity={selected ? 0.96 : 0.65}
                    >
                      <KingsCodeCrown x="-68" y="-36" width="136" height="72" />
                    </g>
                  </g>
                )}
              </g>
              <path
                d={`M152 ${selected ? -5 : 5} H167 L182 5 H195`}
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <circle cx="195" cy="5" r="3" fill="currentColor" />
            </g>
          );
        }).reverse()}
      </svg>
      {ARCHITECTURE_CRATES.map(({ id, title }, i) => {
        const Icon = icons[i];
        return (
          <button
            key={id}
            type="button"
            style={{ top: (top(i) + 5) / 5 + "%", animationDelay: entranceDelay(i) + 85 + "ms" }}
            data-reaction={layerReactions[i]}
            aria-pressed={active === i}
            onClick={() => onSelect(i)}
          >
            <Icon aria-hidden="true" />
            {title}
          </button>
        );
      })}
    </div>
  );
}

export function ArchitectureSection() {
  const [index, setIndex] = useState(0);
  const crate = ARCHITECTURE_CRATES[index];
  return (
    <section id="architecture" className="block-section wrap architecture">
      <div className="intro">
        <h2>Built as a local Rust stack</h2>
        <p>
          KingsCode runs on your machine. Explore the layers behind a thread, from the desktop
          window to the shell running your commands.
        </p>
      </div>
      <LayerStack active={index} onSelect={setIndex} />
      <div className="source-info" aria-live="polite">
        <div key={crate.id}>
          <h3>{crate.title}</h3>
          <p>{crate.detail}</p>
          <a href={`${GITHUB_REPO_URL}/tree/main/${crate.path}`} className="text-link">
            <GitHubMark /> Explore {crate.path} <ArrowUpRight size={15} />
          </a>
        </div>
      </div>
    </section>
  );
}
