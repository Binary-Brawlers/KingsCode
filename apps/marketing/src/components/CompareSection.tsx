"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { setSiteAct } from "@/lib/bot-act";
import { glide } from "@/lib/glide";
import { builderAt, clockAt, edgeAt, readIsles, RESULTS, workAt } from "@/lib/isles";
import { useNear } from "@/lib/near";
import type { BotAct } from "./KingsBot";
import { Check, RotateCcw } from "./LineIcons";

/*
 * One task sent to three models. Each works on its own copy of the same island,
 * and builds a different bridge there as the page scrolls (see lib/isles.ts).
 * Below them is the app's Compare page, with one column under each island.
 */

const models = [
  { name: "Opus 5.6", mark: "/claude.svg", working: "I’m moving the payment form so it loads only when it’s needed.", reply: "Checkout opens in 0.9 seconds. The payment form now loads only when it’s needed." },
  { name: "GPT Sol 6.2", mark: "/codex.svg", dark: true, working: "I found the same request sent four times. I’m removing it now.", reply: "Checkout opens in 1.1 seconds. I saved the delivery prices and removed a repeated request." },
  { name: "Sonnet 5.6", mark: "/claude.svg", working: "I’m checking the size of the product pictures.", reply: "Checkout opens in 1.4 seconds. I made the product pictures smaller." },
] as const;

const acts: Record<"working" | "choose" | "kept", readonly BotAct[]> = {
  working: ["Conducting", "Directing"],
  choose: ["Asking", "Waiting"],
  kept: ["Celebrating", "Presenting"],
};

function painter(stage: HTMLElement) {
  const all = (selector: string) => [...stage.querySelectorAll<HTMLElement>(selector)];
  const sky = stage.querySelector<HTMLElement>(".isles-sky")!;
  const sea = all(".isles-sea");
  const isles = all(".isle").map((isle) => {
    const part = (selector: string) => isle.querySelector<HTMLElement>(selector)!;
    return { float: part(".isle-float"), bridge: part(".isle-bridge"), plan: part(".isle-plan"), hoist: part(".isle-hoist") };
  });
  const cards = all(".isles-card").map((card) => {
    const part = (name: string) => card.querySelector<HTMLElement>(`[data-fact="${name}"]`)!;
    return { card, time: part("time"), cost: part("cost"), added: part("added"), removed: part("removed") };
  });
  let cell = 2;
  const bot = stage.querySelector<HTMLElement>(".isles-bot")!;
  let view = readIsles(stage);
  /** Large screens place the bot's stand-in where the live one flies; small ones keep a corner for it. */
  function stand() {
    const { kept } = stage.dataset;
    const at = builderAt(view, kept === undefined ? undefined : Number(kept), bot.offsetWidth);
    bot.style.transform = window.innerWidth < 1024 ? "" : `translate(${at.x - bot.offsetWidth / 2}px, ${at.y - bot.offsetWidth / 2}px)`;
  }
  const measure = () => { view = readIsles(stage); cell = view.cell; stand(); };
  measure();

  // Only a real change is written, so a finished bridge costs nothing.
  const written = new Map<HTMLElement, string>();
  const changed = (element: HTMLElement, state: string) => {
    if (written.get(element) === state) return false;
    written.set(element, state);
    return true;
  };
  const write = (element: HTMLElement, text: string) => { if (changed(element, text)) element.textContent = text; };

  /** Paints one moment, and says whether all three are done. */
  function paint(progress: number, arriving: number) {
    const clock = clockAt(progress, arriving);
    const way = progress - arriving * 0.4;
    sky.style.transform = `translate3d(${(-way * 34 * cell).toFixed(1)}px, 0, 0)`;
    sea.forEach((layer, i) => { layer.style.transform = `translate3d(${(-way * (26 + i * 34) * cell).toFixed(1)}px, 0, 0)`; });
    let done = true;
    isles.forEach(({ float, bridge, plan, hoist }, i) => {
      const work = workAt(clock, i);
      const built = work.share >= 1;
      done &&= built;
      float.style.transform = `translate3d(0, ${(Math.sin(way * 7 + i * 2.1) * 1.6 * cell).toFixed(1)}px, 0)`;
      const edge = edgeAt(work.share);
      if (changed(bridge, String(edge))) {
        bridge.style.clipPath = built ? "none" : `inset(0 ${100 - edge}% 0 0)`;
        plan.style.clipPath = `inset(0 0 0 ${edge}%)`;
        hoist.style.transform = `translate3d(${(Math.min(edge, 74) - 19) * cell}px, 0, 0)`;
        hoist.style.opacity = String(built || !work.share ? 0 : 1);
      }
      const { card, time, cost, added, removed } = cards[i];
      write(time, work.time);
      write(cost, work.cost);
      write(added, `+${work.added}`);
      write(removed, `−${work.removed}`);
      if (changed(card, String(built))) card.toggleAttribute("data-done", built);
    });
    return done;
  }
  return { paint, stand, measure: () => { measure(); written.clear(); } };
}

export function CompareSection() {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [reduced, setReduced] = useState(true);
  const [near, setNear] = useNear();
  const [seen, setSeen] = useState(false);
  const [done, setDone] = useState(true);
  const [kept, setKept] = useState<number | null>(null);
  const [beat, setBeat] = useState(0);
  const keeps = useRef<(HTMLButtonElement | null)[]>([]);
  const last = useRef(0);
  const again = useRef<HTMLButtonElement>(null);
  const pressed = useRef(false);
  const place = useRef<() => void>(null);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const { paint, measure, stand } = painter(stage.current!);
    place.current = stand;
    const show = (progress: number, arriving: number) => setDone(paint(progress, arriving));
    const run = glide(track.current!, stage.current!, (progress, distance, past) => {
      // The islands are fetched only as they come close.
      setNear((last) => last || distance < 2.2);
      if (reduced) return;
      show(progress, Math.max(0, Math.min(1, distance)));
      // Another section directs the bot as soon as this one has scrolled past.
      setSeen(distance < 0.6 && !past);
    });
    const observer = new ResizeObserver(() => {
      measure();
      if (reduced) show(1, 0);
      else run.refresh();
    });
    observer.observe(stage.current!);
    if (reduced) show(1, 0);
    return () => {
      observer.disconnect();
      run.stop();
    };
  }, [reduced]);

  const phase = kept !== null ? "kept" : done ? "choose" : "working";
  useEffect(() => {
    setBeat(0);
    if (!seen) return;
    const timer = setInterval(() => setBeat((value) => value + 1), 4200);
    return () => clearInterval(timer);
  }, [seen, phase, kept]);
  useEffect(() => {
    if (seen) setSiteAct(acts[phase][beat % 2]);
  }, [seen, phase, beat]);

  // The pressed button goes away; the keyboard moves to what replaces it.
  useEffect(() => {
    place.current?.();
    if (!pressed.current) return;
    pressed.current = false;
    // On a phone only one card is in view, so stay on the one that was pressed.
    (kept === null ? keeps.current[last.current] : again.current)?.focus({ preventScroll: true });
  }, [kept]);
  function keep(index: number | null) {
    pressed.current = true;
    if (index !== null) last.current = index;
    setKept(index);
  }
  // Scrolling back to where they are still at work takes the choice back too.
  useEffect(() => {
    if (!done) setKept(null);
  }, [done]);

  return (
    <section id="compare" className="block-section isles" data-near={near}>
      <div className="isles-track" ref={track}>
        <div className="isles-stage" ref={stage} data-bar="page" data-kept={kept ?? undefined}>
          <div className="isles-scene" aria-hidden="true">
            <i className="isles-stars" />
            <div className="isles-sky"><i /><i /><i /></div>
            <i className="isles-sea" />
          </div>
          <div className="isles-bot" aria-hidden="true">
            <span className="build-pose" style={{ backgroundImage: `url(/site/pose-${kept === null ? 1 : 5}.webp)` }} />
          </div>
          <div className="isles-copy">
            <h2>Compare models on the same task</h2>
            <p>Each one works in its own copy of your project.</p>
          </div>
          {/* Small screens slide this board sideways, one island at a time. */}
          <div className="isles-scroll" tabIndex={-1}>
            <div className="isles-board">
              <div className="isles-row" aria-hidden="true">
                {models.map(({ name }, i) => (
                  <div key={name} className="isle" data-away={kept !== null && kept !== i}>
                    <div className="isle-float">
                      <i className="isle-land" />
                      <i className="isle-plan" />
                      <i className="isle-bridge" style={{ "--art": `url(/isles/bridge-${i}-day.webp)`, "--art-night": `url(/isles/bridge-${i}-night.webp)` } as CSSProperties} />
                      <i className="isle-hoist" />
                    </div>
                  </div>
                ))}
              </div>
              <i className="isles-sea front" aria-hidden="true" />
              <div className="kc-app isles-app" role="group" aria-label="Comparing three models in KingsCode">
                <p className="isles-task"><span>Make checkout faster</span></p>
                <ul>
                  {models.map((model, i) => (
                    <li key={model.name} className="isles-card" data-done data-state={kept === null ? undefined : kept === i ? "kept" : "away"}>
                      <div className="isles-name">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={model.mark} width={17} height={17} alt="" data-flip={"dark" in model} />
                        <h3>{model.name}</h3>
                        <span className="busy">Working</span>
                        <span className="done">{kept !== null && kept !== i ? "Archived" : "Done"}</span>
                      </div>
                      <dl>
                        <div><dt>Time</dt><dd data-fact="time">{workAt(1000, i).time}</dd></div>
                        <div><dt>Cost</dt><dd data-fact="cost">{workAt(1000, i).cost}</dd></div>
                        <div><dt>Changes</dt><dd><span data-fact="added">+{RESULTS[i].added}</span> <span data-fact="removed">−{RESULTS[i].removed}</span></dd></div>
                      </dl>
                      <div className="isles-reply">
                        <span>Last reply</span>
                        <p className="busy">{model.working}</p>
                        <p className="done">{model.reply}</p>
                      </div>
                      {kept === i ? (
                        <button type="button" ref={again} className="quiet" onClick={() => keep(null)}><RotateCcw size={13} /> Choose again</button>
                      ) : (
                        <button type="button" ref={(button) => { keeps.current[i] = button; }} disabled={!done || kept !== null} onClick={() => keep(i)} aria-label={`Keep ${model.name}`}>
                          <Check size={14} /> Keep this one
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
          <p className="sr-only" role="status">{kept !== null && `You kept ${models[kept].name}. The other two threads are archived.`}</p>
        </div>
      </div>
    </section>
  );
}
