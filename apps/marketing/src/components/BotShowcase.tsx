"use client";

import { useInView } from "framer-motion";
import { CalendarDays, GitPullRequest, Pause, Play, RadioTower, ArrowRight } from "./LineIcons";
import { useEffect, useRef, useState } from "react";
import { BotCompanion } from "./BotCompanion";
import { BotThumbnail, KingsBot, bots, type BotState } from "./KingsBot";

const states: BotState[] = ["Working", "Needs you", "Done", "Sleeping"];
const jobs = [
  {
    name: "Standup notes",
    trigger: "Weekdays at 9 AM",
    icon: CalendarDays,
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
    icon: GitPullRequest,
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
    icon: RadioTower,
    updates: [
      "I’m checking the latest rollout.",
      "The build slowed down. Take a look?",
      "The rollout summary is ready.",
      "I’ll wake up on the next deploy.",
    ],
  },
];

export function BotShowcase() {
  const stage = useRef<HTMLDivElement>(null);
  // The stage holds the speech bubble and satellites; only the canvas itself
  // decides whether the bot can draw, so expression buttons below it still work.
  const visible = useInView(stage, { amount: 0.05 });
  const visited = useInView(stage, { once: true });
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
  const [job, setJob] = useState(0);
  // Bumped to abandon any in-flight click reaction when an expression is picked.
  const [override, setOverride] = useState(0);
  const [step, setStep] = useState(0);
  const playing = !(paused ?? reduced);
  const current = jobs[job];
  const running = visible && tabActive && playing;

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
      <section className="block-section bots" id="bots">
        <div className="wrap bot-layout">
          <div className="bot-copy">
            <div className="intro">
              <h2>Bots that work in the background</h2>
              <p>
                Give a bot a job and a trigger. It works in the background and checks in with
                results or questions.
              </p>
            </div>
            <div className="job-list" role="group" aria-label="Bot examples">
              {jobs.map(({ name, trigger, icon: Icon }, i) => (
                <button
                  type="button"
                  key={name}
                  aria-pressed={job === i}
                  data-reaction={["Wait", "Inspect", "Search"][i]}
                  onClick={() => selectJob(i)}
                >
                  <Icon size={21} />
                  <span>
                    {name}
                    <small>{trigger}</small>
                  </span>
                  <ArrowRight size={17} />
                </button>
              ))}
            </div>
          </div>
          <div className="bot-demo" data-playing={running}>
            <div className="bot-scene">
              <div
                className="bot-speech"
                aria-live={playing ? "off" : "polite"}
                key={current.name + step}
              >
                {current.updates[step]}
              </div>
              <div className="main-bot" ref={stage} data-state={states[step]}>
                {!desktop && visited && (
                  <KingsBot
                    index={job}
                    state={states[step]}
                    playing={running}
                    visible={visible && tabActive}
                  />
                )}
              </div>
              {[1, 2].map((offset) => {
                const index = (job + offset) % bots.length;
                return (
                  <button
                    type="button"
                    key={offset}
                    className={`satellite bot-${offset}`}
                    aria-label={`Preview ${jobs[index].name}`}
                    data-reaction="Reveal"
                    onClick={() => selectJob(index)}
                  >
                    <BotThumbnail index={index} />
                  </button>
                );
              })}
            </div>
            <div className="bot-controls" role="group" aria-label="Bot expressions">
              <button
                className="play-toggle"
                type="button"
                onClick={() => setPaused(playing)}
                aria-label={playing ? "Pause bot animation" : "Play bot animation"}
              >
                {playing ? <Pause size={14} /> : <Play size={14} />}
              </button>
              {states.map((name, i) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => selectStep(i)}
                  aria-pressed={step === i}
                >
                  {name}
                </button>
              ))}
            </div>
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
        />
      )}
    </>
  );
}
