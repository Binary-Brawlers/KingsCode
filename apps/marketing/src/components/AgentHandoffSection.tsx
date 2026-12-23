"use client";

import { ArrowUp, ArrowUpRight, GitBranch, Terminal } from "./LineIcons";
import Image from "next/image";
import { memo, useEffect, useRef, useState, type CSSProperties } from "react";
import { setSiteAct } from "@/lib/bot-act";
import { glide } from "@/lib/glide";
import { ACP_SPEC_URL, AGENT_PROVIDERS } from "@/lib/kingscode-data";
import {
  companionAt,
  dawnAt,
  journeyAt,
  lanternAt,
  litAt,
  nameAt,
  readView,
  ridgeAt,
  TOWERS,
  towers,
  travelledAt,
  turnAt,
  wordsAt,
} from "@/lib/ridge";
import { CopyCommand } from "./CopyCommand";
import { CHEVRON, CLIP, Glyph } from "./WorkflowSection";
import type { BotAct } from "./KingsBot";

/*
 * "Hand the thread." One conversation travels along a glowing thread between
 * five towers, one for each agent. The scroll carries the view along the ridge
 * (see lib/ridge.ts), and the app's own window beside it shows the same
 * conversation growing, with its real "Context handoff" line between agents.
 */

// Reuse the app's provider marks from apps/web/src/components/Icons.tsx
// and packages/provider-opencode/src/client.ts in the standalone export.
const marks: Record<string, string> = {
  claude: "/claude.svg",
  codex: "/codex.svg",
  antigravity: "/antigravity.png",
  opencode: "/opencode.svg",
  "custom-acp": "/acp.svg",
};
// These marks are drawn dark; flip them wherever the surface is dark.
const darkMarks = new Set(["codex", "opencode", "custom-acp"]);

const WORKED = ["41s", "1m 12s", "58s", "36s", "49s"];
const HANDOFF = "M7 7h13l-4-4M17 17H4l4 4";
const JOBS = [
  "Finds why search is slow, and fixes it.",
  "Picks up the fix and tests it.",
  "Tries it out in a real browser.",
  "Reviews the change with fresh eyes.",
  "Any agent that speaks ACP can join.",
];
const nameOf = (index: number) =>
  index === TOWERS - 1 ? "your own agent" : AGENT_PROVIDERS[index].name;

function Mark({ id, size }: { id: string; size: number }) {
  return (
    <Image
      src={marks[id]}
      alt=""
      width={size}
      height={size}
      className={darkMarks.has(id) ? "mark-invert" : undefined}
    />
  );
}

// One real tool row per agent, so each turn reads like the app's timeline.
const TOOL_ROWS: Record<string, string> = {
  claude: "pnpm bench search · 840 ms per keystroke",
  codex: "pnpm test search · 31 passed, 0 failed",
  antigravity: "Opened preview localhost:5173 · results.png",
  opencode: "git diff main -- src/search/index.ts",
  "custom-acp": "pnpm test search/rename · 1 passed",
};

const Thread = memo(function Thread() {
  return (
    <div className="ridge-turns">
      {AGENT_PROVIDERS.map((item, i) => (
        <div className="ridge-turn" key={item.id}>
          {i === 0 ? (
            <div className="kc-user">Search lags in large notebooks. Find out why and fix it.</div>
          ) : (
            <div className="kc-divider">
              <span className="rule" />
              <Glyph d={HANDOFF} size={12} />
              <b>Context handoff</b>
              <span className="ends">
                <Mark id={AGENT_PROVIDERS[i - 1].id} size={12} /> {AGENT_PROVIDERS[i - 1].name}
                <span className="arrow">→</span>
                <Mark id={item.id} size={12} /> {item.name}
              </span>
              <span className="rule" />
            </div>
          )}
          <div className="kc-worked">
            Worked for {WORKED[i]} <Glyph d={CHEVRON} size={12} />
          </div>
          <div className="kc-tool">
            <Terminal size={14} />
            <span className="mono">{TOOL_ROWS[item.id]}</span>
          </div>
          <p className="kc-assistant">{item.handoffNote}</p>
        </div>
      ))}
    </div>
  );
});

/** A small lantern of the progress row: lit, or only drawn. */
function Lantern({ lit }: { lit?: boolean }) {
  return (
    <svg viewBox="0 0 10 14" data-lit={lit} aria-hidden="true">
      {lit ? (
        <>
          <path fill="#c48030" d="M1 2h8v1H1zM1 12h8v1H1zM4 0h2v2H4z" />
          <path fill="#fac454" d="M2 3h6v9H2z" />
          <path fill="#ffeca0" d="M3 4h4v7H3z" />
        </>
      ) : (
        <path
          fill="currentColor"
          d="M1 2h2v1H1zM4 2h2v1H4zM7 2h2v1H7zM1 12h2v1H1zM4 12h2v1H4zM7 12h2v1H7zM4 0h2v1H4zM2 4h1v2H2zM2 8h1v2H2zM7 4h1v2H7zM7 8h1v2H7z"
        />
      )}
    </svg>
  );
}

const at = (x: number, y: number, w: number, h: number) =>
  ({ "--x": x, "--y": y, "--w": w, "--h": h }) as CSSProperties;
const LIGHTS = [
  [416, 61, 28, 51],
  [694, 98, 52, 75],
  [1000, 97, 21, 66],
  [1272, 105, 56, 66],
  [1567, 63, 46, 68],
];

/** Puts one frame of the journey on the page. */
function painter(stage: HTMLElement) {
  const one = (selector: string) => stage.querySelector<HTMLElement>(selector)!;
  const all = (selector: string) => [...stage.querySelectorAll<HTMLElement>(selector)];
  const world = one(".ridge-world");
  const far = one(".ridge-far");
  const mid = one(".ridge-mid");
  const moon = one(".ridge-moon");
  const stars = one(".ridge-stars");
  const haze = one(".ridge-haze");
  const dawn = all(".dawn");
  const thread = all(".thread");
  const ahead = one(".thread-ahead");
  const lantern = one(".ridge-lantern");
  const lights = all(".ridge-light");
  const banners = all(".ridge-mark");
  const names = all(".ridge-name");
  const words = all(".ridge-words");
  const steps = all(".ridge-steps button");
  const turns = one(".ridge-turns");
  const list = all(".ridge-turn");
  const bot = one(".ridge-bot");
  let view = readView(stage);
  let botSize = bot.offsetWidth;
  let ends: number[] = [];
  let room = 0;

  function measure() {
    view = readView(stage);
    botSize = bot.offsetWidth;
    room = turns.parentElement!.clientHeight;
    ends = list.map((turn) => turn.offsetTop + turn.offsetHeight);
  }
  measure();

  function paint(progress: number, arriving: number) {
    const place = journeyAt(progress) - arriving * 0.35;
    const { cell } = view;
    const ridge = ridgeAt(place, view);
    world.style.transform = `translate3d(${ridge.x.toFixed(1)}px, ${ridge.y.toFixed(1)}px, 0)`;
    // Mountains further away pass more slowly.
    far.style.transform = `translate3d(${(-(place + 0.7) * 44 * cell).toFixed(1)}px, ${((ridge.y / cell - 100) * 0.12 * cell).toFixed(1)}px, 0)`;
    mid.style.transform = `translate3d(${(-(place + 0.7) * 116 * cell).toFixed(1)}px, ${((ridge.y / cell - 100) * 0.35 * cell).toFixed(1)}px, 0)`;
    stars.style.transform = `translate3d(${(-(place + 0.7) * 8 * cell).toFixed(1)}px, 0, 0)`;
    const light = dawnAt(place);
    for (const layer of dawn) {
      layer.style.opacity = light.toFixed(3);
      layer.style.visibility = light ? "visible" : "hidden";
    }
    stars.style.opacity = (1 - light * 0.9).toFixed(3);
    moon.style.opacity = haze.style.opacity = (1 - light).toFixed(3);
    moon.style.transform = `translate3d(${(-place * 1.5 * cell).toFixed(1)}px, ${(place * place * 1.6 * cell).toFixed(1)}px, 0)`;

    const travelled = travelledAt(place) * 100;
    for (const layer of thread)
      layer.style.clipPath = `inset(-20% ${(100 - travelled).toFixed(3)}% -20% -2%)`;
    ahead.style.clipPath = `inset(0 0 0 ${travelled.toFixed(3)}%)`;
    const spot = lanternAt(place);
    lantern.style.transform = `translate3d(${((spot.x - 6) * cell).toFixed(1)}px, ${((spot.y + 1) * cell).toFixed(1)}px, 0)`;
    const guide = companionAt(place, view, botSize);
    bot.style.transform = `translate3d(calc(${guide.x.toFixed(1)}px - 50%), calc(${guide.y.toFixed(1)}px - 50%), 0)`;

    for (let i = 0; i < TOWERS; i++) {
      const lit = litAt(place, i);
      lights[i].style.opacity = lit.toFixed(3);
      banners[i].style.opacity = (0.5 + lit * 0.5).toFixed(3);
      const { shown, drift } = wordsAt(progress, i);
      const { style } = words[i];
      style.visibility = shown > 0.01 ? "visible" : "hidden";
      style.opacity = shown.toFixed(3);
      style.transform = `translateY(${(-drift * 22).toFixed(1)}px)`;
      const roll = i - nameAt(progress);
      names[i].style.visibility = Math.abs(roll) < 1 ? "visible" : "hidden";
      names[i].style.transform = `translateY(${(roll * 1.12).toFixed(3)}em)`;
      const turn = turnAt(place, i);
      list[i].style.opacity = turn.toFixed(3);
      list[i].style.transform = `translateY(${((1 - turn) * 18).toFixed(1)}px)`;
      steps[i].style.setProperty("--lit", lit.toFixed(3));
      steps[i].style.setProperty("--fill", Math.max(0, Math.min(1, place - i + 1)).toFixed(3));
    }
    // The conversation starts at the top of its window, and scrolls once it is full.
    const here = Math.max(0, Math.min(TOWERS - 1, place));
    const from = Math.min(TOWERS - 2, Math.floor(here));
    const end = ends[from] + (ends[from + 1] - ends[from]) * (here - from);
    turns.style.transform = `translate3d(0, ${Math.min(16, room - end - 12).toFixed(1)}px, 0)`;
  }
  return { paint, measure };
}

const ACTS: readonly BotAct[] = ["Relaying", "Nodding"];

export function AgentHandoffSection() {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [reduced, setReduced] = useState(true);
  const [still, setStill] = useState(0);
  const [index, setIndex] = useState(0);
  const [seen, setSeen] = useState(false);
  const [near, setNear] = useState(false);
  const [beat, setBeat] = useState(0);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const { paint, measure } = painter(stage.current!);
    const show = (progress: number, arriving: number) => {
      paint(progress, arriving);
      setIndex(Math.max(0, Math.min(TOWERS - 1, Math.floor(progress * TOWERS))));
    };
    const observer = new ResizeObserver(() => {
      measure();
      if (reduced) show((still + 0.5) / TOWERS, 0);
      else run?.refresh();
    });
    observer.observe(stage.current!);
    const run = glide(track.current!, stage.current!, (progress, distance, past) => {
      // The night scene is fetched only as it comes close.
      setNear((last) => last || distance < 2.2);
      if (reduced) return;
      show(progress, Math.max(0, Math.min(1, distance)));
      // Another section directs the bot as soon as this one has scrolled past.
      setSeen(distance < 0.6 && !past);
    });
    if (reduced) show((still + 0.5) / TOWERS, 0);
    return () => {
      observer.disconnect();
      run.stop();
    };
  }, [reduced, still]);

  useEffect(() => {
    setBeat(0);
    if (!seen) return;
    const timer = setInterval(() => setBeat((value) => value + 1), 4200);
    return () => clearInterval(timer);
  }, [seen, index]);
  useEffect(() => {
    if (!seen) return;
    if (index === TOWERS - 1) setSiteAct(beat % 2 ? "Presenting" : "Celebrating");
    else setSiteAct(ACTS[beat % 2]);
  }, [seen, index, beat]);

  function visit(agent: number) {
    if (reduced) return setStill(agent);
    const range = track.current!.offsetHeight - stage.current!.offsetHeight;
    window.scrollTo({
      top:
        track.current!.getBoundingClientRect().top +
        window.scrollY +
        ((agent + 0.5) / TOWERS) * range,
      behavior: "smooth",
    });
  }

  return (
    <section id="agents" className="block-section agents ridge" data-near={near}>
      <div className="ridge-track" ref={track}>
        <div className="ridge-stage" ref={stage} data-bar="light">
          <div className="ridge-scene" aria-hidden="true">
            <i className="ridge-sky dawn" />
            <i className="ridge-stars" />
            <i className="ridge-moon" />
            <div className="ridge-far">
              <i />
              <i className="dawn" />
            </div>
            <div className="ridge-mid">
              <i />
              <i className="dawn" />
            </div>
            <div className="ridge-world">
              <i className="ridge-land" />
              {LIGHTS.map(([x, y, w, h], i) => (
                <i
                  key={i}
                  className="ridge-light"
                  style={
                    { ...at(x, y, w, h), "--art": `url(/ridge/lit-${i}.webp)` } as CSSProperties
                  }
                />
              ))}
              <i className="ridge-land dawn" />
              {towers.map(({ x, banner }, i) => (
                <span key={i} className="ridge-mark" style={at(x - 7, banner - 7, 14, 14)}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={marks[AGENT_PROVIDERS[i].id]} alt="" data-flip={i === 1 || i === 3} />
                </span>
              ))}
              <i className="thread-ahead" />
              <i className="thread glow" />
              <i className="thread" />
              <i className="ridge-lantern" />
            </div>
            <i className="ridge-haze" />
          </div>
          <div className="ridge-bot" aria-hidden="true">
            <span
              className="build-pose"
              style={{ backgroundImage: `url(/site/pose-${index === TOWERS - 1 ? 5 : 6}.webp)` }}
            />
          </div>

          <div className="ridge-copy">
            <h2>
              Hand the thread{" "}
              <span className="ridge-to">
                to{" "}
                <span className="ridge-names">
                  {AGENT_PROVIDERS.map((item, i) => (
                    <span key={item.id} className="ridge-name" data-on={i === index}>
                      {nameOf(i)}.
                    </span>
                  ))}
                </span>
              </span>
            </h2>
            <div className="ridge-steps" role="group" aria-label="Agents">
              {AGENT_PROVIDERS.map((item, i) => (
                <button
                  key={item.id}
                  type="button"
                  aria-label={`Agent ${i + 1}: ${nameOf(i)}`}
                  aria-current={i === index ? "step" : undefined}
                  onClick={() => visit(i)}
                >
                  <Lantern />
                  <Lantern lit />
                </button>
              ))}
              <p className="sr-only">
                Agent {index + 1} of {TOWERS}
              </p>
            </div>
            <div className="ridge-panels">
              {AGENT_PROVIDERS.map((item, i) => (
                <div
                  key={item.id}
                  className="ridge-words"
                  data-on={i === index}
                  inert={i !== index}
                >
                  <h3>{JOBS[i]}</h3>
                  <p>{item.summary}</p>
                  {i === TOWERS - 1 ? (
                    <p className="ridge-acp">
                      <span>{item.installSnippet}</span>{" "}
                      <a className="text-link" href={ACP_SPEC_URL}>
                        Read the ACP spec <ArrowUpRight size={15} aria-hidden="true" />
                      </a>
                    </p>
                  ) : (
                    <CopyCommand command={item.installSnippet} />
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="ridge-window">
            <div
              className="kc-app solo"
              role="group"
              aria-label="A KingsCode thread passed between agents"
            >
              <div className="kc-main">
                <div className="kc-header">
                  <span className="badge fn">FN</span>
                  <span className="crumb">fieldnotes</span>
                  <span className="sep">/</span>
                  <b>Speed up search</b>
                  <span className="branch">
                    <GitBranch size={12} /> perf/search-index
                  </span>
                </div>
                <div className="ridge-thread">
                  <Thread />
                </div>
                <div className="kc-composer">
                  <span className="placeholder">Ask anything. @ files, $ skills, / commands</span>
                  <div className="kc-composer-bar">
                    <Glyph d={CLIP} />
                    <span className="model" key={index}>
                      <Mark id={AGENT_PROVIDERS[index].id} size={13} />{" "}
                      {AGENT_PROVIDERS[index].name}
                    </span>
                    <span className="send" aria-hidden="true">
                      <ArrowUp size={13} />
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="ridge-morning">
        <div className="wrap ridge-why">
          <p>
            Agents can’t read each other’s sessions. When you switch, KingsCode gives the next one
            your conversation so far, so you never start again.
          </p>
        </div>
      </div>
    </section>
  );
}
