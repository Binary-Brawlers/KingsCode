"use client";

import Image from "next/image";
import { useInView } from "framer-motion";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { STARTER, estimate, formatDollars } from "@/lib/cloud";
import { ArrowUp, Check, RotateCcw } from "../LineIcons";

/*
 * From a message to a live project on three sheets that slide over each other.
 * Every sheet has a pixel scene that answers its control: sending the message
 * loads an airship, allowing the price opens a gate, and each finished build
 * step adds a floor to a tower.
 */

const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Sticks to the top, or by its bottom edge when it is taller than the screen. */
function Sheet({ name, children }: { name: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const sheet = ref.current!;
    const measure = () => {
      sheet.style.top = `${Math.min(0, window.innerHeight - sheet.offsetHeight)}px`;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(sheet);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return (
    <article className={`sheet sheet-${name}`} ref={ref}>
      {children}
      {/* Darkens as the next sheet slides over (see CloudMotion). */}
      <div className="sheet-shade" aria-hidden="true" />
    </article>
  );
}

export function CloudSteps() {
  return (
    <section className="cloud-steps" id="deploy" aria-label="How deploying works">
      <Ask />
      <Approve />
      <Live />
    </section>
  );
}

const AGENTS = [
  ["Claude Code", "/claude.svg"],
  ["Codex", "/codex.svg"],
  ["Antigravity", "/antigravity.png"],
  ["OpenCode", "/opencode.svg"],
] as const;

function Ask() {
  const [agent, setAgent] = useState(0);
  // The crate is hoisted, the ship leaves, then a new one arrives.
  const [trip, setTrip] = useState<"ready" | "loading" | "away">("ready");
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach(window.clearTimeout), []);

  function send() {
    if (trip !== "ready") return;
    setTrip("loading");
    timers.current = [
      window.setTimeout(() => setTrip("away"), calm() ? 0 : 1300),
      window.setTimeout(() => setTrip("ready"), 5200),
    ];
  }

  return (
    <Sheet name="ask">
      <div className="launch" data-trip={trip} aria-hidden="true">
        <i className="launch-dock" />
        <div className="launch-ship">
          <i className="launch-crate" />
          <i className="launch-airship" />
        </div>
      </div>
      <i className="sheet-clouds" aria-hidden="true" />
      <div className="cloud-wide sheet-copy">
        <h2>Ask the agent you already use.</h2>
        <p>
          It packs the project, leaves your .env files behind and works out the hosting it needs.
        </p>
        <div className="composer">
          <p>
            {trip === "ready"
              ? "Deploy this project."
              : `${AGENTS[agent][0]} is packing your project.`}
          </p>
          <div className="composer-bar">
            <div role="group" aria-label="Choose an agent">
              {AGENTS.map(([name, mark], i) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={agent === i}
                  aria-label={name}
                  title={name}
                  onClick={() => setAgent(i)}
                >
                  <Image src={mark} alt="" width={22} height={22} />
                </button>
              ))}
            </div>
            <span>{AGENTS[agent][0]}</span>
            <button
              type="button"
              className="composer-send"
              aria-label="Send"
              disabled={trip !== "ready"}
              onClick={send}
            >
              <ArrowUp size={20} />
            </button>
          </div>
        </div>
      </div>
    </Sheet>
  );
}

const BALANCE = 12.4;
const PRICE = estimate(STARTER).total;

function Approve() {
  const [answer, setAnswer] = useState<"allow" | "deny" | null>(null);
  return (
    <Sheet name="approve">
      <div className="rampart" data-open={answer === "allow"} aria-hidden="true">
        <span>
          <i />
        </span>
      </div>
      <div className="cloud-wide sheet-copy">
        <h2>Nothing passes without you.</h2>
        <p>Anything that costs money waits for your answer, whatever permissions the agent has.</p>
      </div>
      <div className="cloud-wide permit-place">
        <div className="permit">
          <h3>Deploy to KingsCode Cloud?</h3>
          <p className="permit-price">
            <strong>{formatDollars(PRICE)}</strong> for 30 days
          </p>
          <dl>
            <div>
              <dt>New app</dt>
              <dd>48 files, 1.2 MB</dd>
            </div>
            <div>
              <dt>Region</dt>
              <dd>Germany</dd>
            </div>
            <div>
              <dt>Balance after</dt>
              <dd>{formatDollars(answer === "deny" ? BALANCE : BALANCE - PRICE)}</dd>
            </div>
          </dl>
          <div className="permit-answer">
            {answer === null ? (
              <>
                <button type="button" onClick={() => setAnswer("deny")}>
                  Don’t allow
                </button>
                <button type="button" className="strong" onClick={() => setAnswer("allow")}>
                  Allow
                </button>
              </>
            ) : (
              <>
                <p role="status">{answer === "allow" ? "Approved." : "Nothing charged."}</p>
                <button type="button" onClick={() => setAnswer(null)}>
                  Ask again
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </Sheet>
  );
}

const STAGES = [
  ["Project packed", "48 files"],
  ["Files uploaded", "1.2 MB"],
  ["App built", "52 seconds"],
  ["App started", "Germany"],
] as const;

function Live() {
  const list = useRef<HTMLOListElement>(null);
  const seen = useInView(list, { once: true, amount: 0.8 });
  const [done, setDone] = useState<number>(STAGES.length);
  const [run, setRun] = useState(0);

  // Build the tower as the list comes into view, and again on request.
  useEffect(() => {
    if (!seen || calm()) return;
    let next = 0;
    setDone(0);
    const timer = window.setInterval(() => {
      setDone(++next);
      if (next >= STAGES.length) window.clearInterval(timer);
    }, 900);
    return () => window.clearInterval(timer);
  }, [seen, run]);
  const online = done === STAGES.length;

  return (
    <Sheet name="live">
      <div className="harbour" data-floors={done} aria-hidden="true">
        <i className="harbour-village" />
        <div className="harbour-tower">
          <i className="harbour-rays" />
          <i className="harbour-floors" />
          <i className="harbour-lamp" />
        </div>
      </div>
      <div className="cloud-wide sheet-copy">
        <h2>Get a link you can share.</h2>
        <p>
          The agent watches the build to the end. If something breaks, it reads the logs, fixes the
          cause and tries again.
        </p>
        <ol className="stages" ref={list}>
          {STAGES.map(([stage, detail], i) => (
            <li key={stage} data-done={i < done}>
              <i aria-hidden="true">{i < done && <Check size={15} animated={false} />}</i>
              {stage}
              <span>{detail}</span>
            </li>
          ))}
        </ol>
        <div className="stages-end">
          <p role="status">{online ? "Your project is online." : "Building your project."}</p>
          <button type="button" disabled={!online} onClick={() => setRun(run + 1)}>
            <RotateCcw size={16} /> Build again
          </button>
        </div>
      </div>
    </Sheet>
  );
}
