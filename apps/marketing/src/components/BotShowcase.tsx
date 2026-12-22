"use client";

import { useInView } from "framer-motion";
import { Pause, Play } from "./LineIcons";
import { useEffect, useRef, useState } from "react";
import { BotCompanion } from "./BotCompanion";
import { BotThumbnail, KingsBot, type BotRenderStatus, type BotState } from "./KingsBot";

const states: BotState[] = ["Working", "Needs you", "Done", "Sleeping"];
const reactions = ["Wait", "Inspect", "Search"] as const;
const jobs = [
  {
    name: "Standup notes",
    trigger: "Weekdays at 9 AM",
    updates: [
      "I’m checking yesterday’s commits.",
      "Should I include the API blocker?",
      "Your standup notes are ready.",
      "I’ll check again next weekday.",
    ],
  },
  {
    name: "Review sweep",
    trigger: "When a thread finishes",
    updates: [
      "I’m checking for unreviewed changes.",
      "Two branches need a review. Start with auth?",
      "I’ve listed both diffs for review.",
      "I’ll wait for the next thread.",
    ],
  },
  {
    name: "Deploy watch",
    trigger: "On a deploy webhook",
    updates: [
      "I’m checking the latest rollout.",
      "The build slowed down. Take a look?",
      "The rollout summary is ready.",
      "I’ll wake up on the next deploy.",
    ],
  },
];

export function BotShowcase() {
  const section = useRef<HTMLElement>(null);
  const stage = useRef<HTMLSpanElement>(null);
  // The stage holds the speech bubble and satellites; only the canvas itself
  // decides whether the bot can draw, so expression buttons below it still work.
  const visible = useInView(stage, { amount: 0.05 });
  const visited = useInView(section, { once: true });
  // Phones start loading the bot a screen early, so it is awake on arrival.
  const near = useInView(section, { once: true, margin: "900px 0px" });
  const [desktop, setDesktop] = useState(false);
  const [reduced, setReduced] = useState(true);
  const [tabActive, setTabActive] = useState(true);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const wide = window.matchMedia("(min-width: 64rem)");
    const update = () => {
      setReduced(media.matches);
      setDesktop(wide.matches);
    };
    const visibility = () => setTabActive(!document.hidden);
    visibility();
    update();
    wide.addEventListener("change", update);
    media.addEventListener("change", update);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      wide.removeEventListener("change", update);
      media.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const [paused, setPaused] = useState<boolean | null>(null);
  const [renderStatus, setRenderStatus] = useState<BotRenderStatus>("loading");
  const [job, setJob] = useState(0);
  // Bumped to abandon any in-flight click reaction when an expression is picked.
  const [override, setOverride] = useState(0);
  const [step, setStep] = useState(0);
  const playing = !(paused ?? reduced);
  const current = jobs[job];
  const running = visible && tabActive && playing && renderStatus === "ready";

  useEffect(() => {
    if (!running) return;

    const timer = setTimeout(() => {
      if (step === states.length - 1) setJob((value) => (value + 1) % jobs.length);
      setStep((step + 1) % states.length);
    }, 4500);
    return () => clearTimeout(timer);
  }, [running, step, job]);

  function selectJob(index: number) {
    setJob(index);
    setStep(0);
    setOverride((value) => value + 1);
  }

  function selectStep(index: number) {
    setStep(index);
    setOverride((value) => value + 1);
  }

  return (
    <>
      <section className="block-section bots" id="bots" ref={section}>
        <div className="wrap court" data-playing={running} data-render-status={renderStatus}>
          {/* The companion bot docks inside the headline, between the words. */}
          <h2 className="court-title">
            <span className="court-title-lead">
              <span>Bots that</span>{" "}
              <span className="court-dock" aria-hidden="true">
                <span className="bot-speech" key={current.name + step}>
                  {current.updates[step]}
                </span>
                <span className="main-bot" ref={stage} data-state={states[step]}>
                  {!desktop && near && (
                    <KingsBot index={job} state={states[step]} playing={running} visible={visible && tabActive} onStatus={setRenderStatus} />
                  )}
                </span>
              </span>{" "}
              <span>work</span>
            </span>{" "}
            <span className="court-title-tail">while you’re away.</span>
          </h2>
          <p className="sr-only" aria-live={running ? "off" : "polite"}>{current.updates[step]}</p>

          <div className="court-sub">
            <p>
              Give a bot a job and a trigger. It works in the background and checks in with
              results or questions.
            </p>
            <p className="bot-status" role="status">
              {renderStatus === "loading" && "Loading the live bot…"}
              {renderStatus === "unavailable" && "The live bot couldn’t load. You can still explore the jobs below."}
            </p>
            <div className="bot-controls" role="group" aria-label="Bot expressions">
              <button
                className="play-toggle"
                type="button"
                disabled={renderStatus !== "ready"}
                onClick={() => setPaused(playing)}
                aria-label={playing ? "Pause bot animation" : "Play bot animation"}
              >
                {playing ? <Pause size={14} /> : <Play size={14} />}
              </button>
              {states.map((name, i) => (
                <button key={name} type="button" disabled={renderStatus !== "ready"} onClick={() => selectStep(i)} aria-pressed={step === i}>
                  {name}
                </button>
              ))}
            </div>
          </div>

          <div className="job-cols" role="group" aria-label="Bot examples">
            {jobs.map(({ name, trigger }, i) => (
              <button type="button" key={name} aria-pressed={job === i}
                data-reaction={reactions[i]} onClick={() => selectJob(i)}>
                <span className="job-bot"><BotThumbnail index={i} /></span>
                <b>{name}</b>
                <small>{trigger}</small>
                <span className="job-line">{job === i ? current.updates[step] : jobs[i].updates[3]}</span>
              </button>
            ))}
          </div>
        </div>
      </section>
      {desktop && (playing || visited) && (
        <BotCompanion
          playing={playing}
          active={tabActive && (playing || visible)}
          job={job}
          expression={states[step]}
          override={override}
          onStatus={setRenderStatus}
        />
      )}
    </>
  );
}
