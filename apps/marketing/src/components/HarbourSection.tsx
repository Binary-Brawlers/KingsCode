"use client";

import { useEffect, useRef, useState } from "react";
import { setSiteAct } from "@/lib/bot-act";
import { glide } from "@/lib/glide";
import { deckhandAt, driftAt, goldAt, MOMENTS, momentAt, NAME, pointerAt, progressOf, readHarbour, screenAt, STILLS, swellAt, wordsAt } from "@/lib/harbour";
import { useNear } from "@/lib/near";
import type { BotAct } from "./KingsBot";
import { Tip } from "./Tip";

/*
 * Agents using desktop apps. Every sail in the harbour is an app window; the
 * agent works in the nearest one, under the real Stop bar. Apps it may never
 * open wait behind a chain. The scroll moves it all (see lib/harbour.ts).
 */

const moments = [
  { name: "See the screen", detail: "The agent looks at the app it needs, once you turn on computer use in Settings.", tip: ["computer use on Linux", "On Linux, what an agent can do depends on your desktop."] },
  { name: "Click and type", detail: "It uses your mouse and keyboard to do the task." },
  { name: "Stop it at any time", detail: "Press Stop, or press Escape twice.", tip: ["pressing Escape twice", "Pressing Escape twice works on Mac and Windows."] },
] as const;
const acts: readonly (readonly [BotAct, BotAct])[] = [["Searching", "Reading"], ["Directing", "Conducting"], ["Waiting", "Nodding"]];
const invoices = [["INV-1042", "$1,240.00"], ["INV-1041", "$860.00"], ["INV-1040", "$2,115.50"], ["INV-1039", "$430.00"]];

function Flag({ gold }: { gold?: boolean }) {
  return (
    <svg viewBox="0 0 13 15" data-gold={gold} aria-hidden="true">
      <path className="pole" d="M1 0h1v15H1z" />
      <path className="lit" d="M2 1h10v2h-1v1h-1v1h1v1h1v2H2z" />
      <path className="shade" d="M2 6h10v2H2z" />
    </svg>
  );
}

function painter(stage: HTMLElement) {
  const one = (selector: string) => stage.querySelector<HTMLElement>(selector)!;
  const all = (selector: string) => [...stage.querySelectorAll<HTMLElement>(selector)];
  const sky = one(".harbour-sky");
  const sea = one(".harbour-sea");
  const boat = one(".harbour-boat");
  const cove = one(".harbour-cove");
  const float = one(".ship-float");
  const pointer = one(".sail-pointer");
  const dialog = one(".sail-dialog");
  const typed = one(".sail-typed");
  const step = one(".stop-step");
  const words = all(".harbour-words");
  const flags = all(".harbour-flags button");
  const targets = ["page", "export", "file", "save", "stop"].map((name) => one(`[data-spot="${name}"]`));
  const bot = one(".harbour-bot");
  let view = readHarbour(stage);
  let size = 0;
  let cell = 2;
  let spots: { x: number; y: number }[] = [];
  const written = new Map<HTMLElement, string>();
  const changed = (element: HTMLElement, state: string) => {
    if (written.get(element) === state) return false;
    written.set(element, state);
    return true;
  };

  // Read once: the pointer's goals keep their place on the ship, whatever the ship does.
  function measure() {
    view = readHarbour(stage);
    cell = view.cell;
    // Small screens keep a corner for the bot instead.
    size = window.innerWidth < 1024 ? 0 : bot.offsetWidth;
    bot.style.transform = "";
    // The closed dialog sits a little low; the pointer aims for where it opens.
    dialog.style.transform = "";
    const from = float.getBoundingClientRect();
    spots = targets.map((target, i) => {
      const box = target.getBoundingClientRect();
      const [across, down] = i === 0 ? [0.8, 0.86] : i === 2 ? [0.7, 0.3] : [0.6, 0.62];
      return { x: box.left - from.left + box.width * across, y: box.top - from.top + box.height * down };
    });
    written.clear();
  }
  measure();

  function paint(progress: number, held: number) {
    const slide = (element: HTMLElement, x: number, y = 0) => {
      element.style.transform = `translate3d(${(x * cell).toFixed(1)}px, ${(y * cell).toFixed(1)}px, 0)`;
    };
    // Clouds and waves go on; the ships and the agent's work wait while it is stopped.
    slide(sky, driftAt(progress).sky);
    slide(sea, driftAt(progress).sea);
    slide(cove, 0, swellAt(progress, 2) * 0.5);
    slide(boat, driftAt(held).boat, swellAt(held, 1));
    slide(float, driftAt(held).ship, swellAt(held));

    if (size) {
      const at = deckhandAt(held, view, size);
      bot.style.transform = `translate3d(${(at.x - size / 2).toFixed(1)}px, ${(at.y - size / 2).toFixed(1)}px, 0)`;
    }

    const screen = screenAt(held);
    if (changed(dialog, screen.dialog.toFixed(3))) {
      dialog.style.opacity = screen.dialog.toFixed(3);
      dialog.style.visibility = screen.dialog ? "visible" : "hidden";
      dialog.style.transform = `translateY(${((1 - screen.dialog) * 14).toFixed(1)}px)`;
    }
    if (changed(typed, String(screen.typed))) typed.textContent = NAME.slice(0, screen.typed);
    if (changed(step, screen.step)) step.textContent = screen.step;
    const { from, to, along } = pointerAt(held);
    const [a, b] = [spots[from], spots[to]];
    pointer.style.transform = `translate3d(${(a.x + (b.x - a.x) * along).toFixed(1)}px, ${(a.y + (b.y - a.y) * along).toFixed(1)}px, 0)`;

    for (let i = 0; i < MOMENTS; i++) {
      const { shown, drift } = wordsAt(progress, i);
      const gold = goldAt(progress, i).toFixed(3);
      if (changed(flags[i], gold)) flags[i].style.setProperty("--gold", gold);
      if (!changed(words[i], `${shown.toFixed(3)} ${drift.toFixed(3)}`)) continue;
      const { style } = words[i];
      style.visibility = shown > 0.01 ? "visible" : "hidden";
      style.opacity = shown.toFixed(3);
      style.transform = `translateY(${(-drift * (drift > 0 ? 10 : 20)).toFixed(1)}px)`;
    }
  }
  return { paint, measure };
}

export function HarbourSection() {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [reduced, setReduced] = useState(true);
  const [still, setStill] = useState(0);
  const [moment, setMoment] = useState(0);
  const [passed, setPassed] = useState(false);
  // What the visitor pressed; until then the scroll decides.
  const [choice, setChoice] = useState<"stop" | "go" | null>(null);
  const [seen, setSeen] = useState(false);
  const [near, setNear] = useNear();
  const [beat, setBeat] = useState(0);
  const now = useRef(0);
  const held = useRef<number | null>(null);
  const repaint = useRef<() => void>(null);
  const button = useRef<HTMLButtonElement>(null);
  const stopped = choice ? choice === "stop" : passed;

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const { paint, measure } = painter(stage.current!);
    const show = (progress: number) => {
      now.current = progress;
      paint(progress, held.current ?? progress);
      setMoment(momentAt(progress));
      const past = screenAt(progress).stopped;
      setPassed(past);
      if (!past) setChoice((last) => (last === "go" ? null : last));
    };
    const run = glide(track.current!, stage.current!, (progress, distance, past) => {
      // The harbour is fetched only as it comes close.
      setNear((last) => last || distance < 2.2);
      // What was stopped starts again once the harbour is out of sight.
      if (distance > 1 || distance < -4) setChoice(null);
      if (reduced) return;
      show(progress);
      // Another section directs the bot as soon as this one has scrolled past.
      setSeen(distance < 0.6 && !past);
    });
    repaint.current = () => show(reduced ? STILLS[still] : now.current);
    const observer = new ResizeObserver(() => {
      measure();
      repaint.current?.();
      if (!reduced) run.refresh();
    });
    observer.observe(stage.current!);
    observer.observe(stage.current!.querySelector(".sail")!);
    repaint.current();
    return () => {
      observer.disconnect();
      run.stop();
    };
  }, [reduced, still]);

  // Stopping holds the ships and the agent where they are.
  useEffect(() => {
    held.current = stopped ? now.current : null;
    // The live bot beside the ship reads this, so it waits with it.
    if (stopped) stage.current!.dataset.held = String(now.current);
    else delete stage.current!.dataset.held;
    repaint.current?.();
  }, [stopped]);

  useEffect(() => {
    setBeat(0);
    if (!seen) return;
    const timer = setInterval(() => setBeat((value) => value + 1), 4200);
    return () => clearInterval(timer);
  }, [seen, moment, stopped]);
  useEffect(() => {
    if (!seen) return;
    setSiteAct(stopped ? (beat % 2 ? "Waiting" : "Saluting") : acts[moment][beat % 2]);
  }, [seen, moment, beat, stopped]);

  function visit(next: number) {
    if (reduced) return setStill(next);
    const range = track.current!.offsetHeight - stage.current!.offsetHeight;
    window.scrollTo({
      top: track.current!.getBoundingClientRect().top + window.scrollY + progressOf(next) * range,
      behavior: "smooth",
    });
  }

  return (
    <section id="computer-use" className="block-section harbour" data-near={near}>
      <div className="harbour-track" ref={track}>
        <div className="harbour-stage" ref={stage} data-bar="page" data-stopped={stopped}>
          <div className="harbour-scene" aria-hidden="true">
            <i className="harbour-stars" /><i className="harbour-moon" />
            <div className="harbour-sky"><i /><i /><i /></div>
            <i className="harbour-coast" /><i className="harbour-coast right" />
            <i className="harbour-sea" />
            <div className="harbour-boat">
              <i className="boat-hull" />
              <div className="boat-sail">
                <p><b>Invoice</b><b>Total</b></p>
                {invoices.map(([id, total]) => <p key={id}><span>{id}</span><span>{total}</span></p>)}
              </div>
            </div>
          </div>

          <div className="harbour-ship">
            <div className="ship-float">
              <i className="ship-hull" aria-hidden="true" />
              <div className="sail" aria-hidden="true">
                <div className="sail-app">
                  <p className="sail-bar">Fieldnotes <svg viewBox="0 0 58 12"><path d="M1 6.500h9M24.500 1.500h9v9h-9zM47.500 1.500l9 9m0-9-9 9" /></svg></p>
                  <div className="sail-notes">
                    <p data-on>River walk</p><p>Market list</p><p>Garden plan</p><p>Bird sightings</p><p>Recipes to try</p>
                  </div>
                  <div className="sail-page" data-spot="page">
                    <b className="sail-export" data-spot="export">Export</b>
                    <h4>River walk</h4>
                    <p>Two herons by the old mill, one grey wagtail. The path past the weir is dry again.</p>
                    <p>Next time: bring the long lens and leave before eight.</p>
                  </div>
                  <div className="sail-dialog">
                    <h4>Export note</h4>
                    <span>File name</span>
                    <p data-spot="file"><span className="sail-typed" /><i /></p>
                    <div><b>Cancel</b><b data-spot="save">Export</b></div>
                  </div>
                </div>
              </div>
              <div className="stop-bar" role="group" aria-label="KingsCode Stop bar">
                <p>
                  <b role="status">{stopped ? "Claude Code has stopped" : "Claude Code is using Fieldnotes"}</b>
                  <small className="stop-step" aria-hidden="true" />
                </p>
                <button type="button" ref={button} data-spot="stop" data-stop={!stopped} onClick={() => setChoice(stopped ? "go" : "stop")}>
                  {stopped ? "Start again" : "Stop"}
                </button>
              </div>
              <svg className="sail-pointer" viewBox="0 0 15 19" aria-hidden="true">
                <path d="M1 1v14l3.600-3.300 2.300 5.400 2.500-1-2.300-5.300h5z" />
              </svg>
            </div>
          </div>

          <div className="harbour-cove">
            <p className="sr-only">Agents can’t open password managers or system settings.</p>
            <span aria-hidden="true">Passwords</span><span aria-hidden="true">System settings</span>
          </div>
          <i className="harbour-dock" aria-hidden="true" /><i className="harbour-stores" aria-hidden="true" />
          <div className="harbour-bot" aria-hidden="true">
            <span className="build-pose" style={{ backgroundImage: `url(${["/site/pose-3", "/site/pose-2", "/bots/pose-0"][moment]}.webp)` }} />
          </div>

          <div className="harbour-copy">
            <h2>Let agents <span>use your apps</span></h2>
            <div className="harbour-flags" role="group" aria-label="Moments">
              {moments.map(({ name }, i) => (
                <button key={name} type="button" aria-label={name} aria-current={i === moment ? "step" : undefined}
                  onClick={() => visit(i)}><Flag /><Flag gold /></button>
              ))}
            </div>
            <div className="harbour-panels">
              {moments.map((item, i) => (
                <div key={item.name} className="harbour-words" data-on={i === moment} inert={i !== moment}>
                  <h3>{item.name}</h3>
                  <p>{item.detail}{"tip" in item && <Tip about={item.tip[0]}>{item.tip[1]}</Tip>}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
