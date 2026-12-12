"use client";

import { useInView, useMotionValueEvent, useScroll } from "framer-motion";
import { CalendarDays, GitPullRequest, Pause, Play, RadioTower, ArrowRight, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { KingsBot, BotPoster, bots, type BotState } from "./KingsBot";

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
  const visible = useInView(stage);
  const [reduced, setReduced] = useState(true);
  const [tabActive, setTabActive] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [pastBots, setPastBots] = useState(false);
  const { scrollY } = useScroll();
  useMotionValueEvent(scrollY, "change", () => {
    setPastBots((stage.current?.getBoundingClientRect().bottom ?? Infinity) < 0);
  });
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    const visibility = () => setTabActive(!document.hidden);
    visibility();
    update();
    media.addEventListener("change", update);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      media.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const [paused, setPaused] = useState<boolean | null>(null);
  const [job, setJob] = useState(0);
  const [step, setStep] = useState(0);
  const playing = !(paused ?? reduced);
  const current = jobs[job];
  const running = visible && tabActive && playing;

  useEffect(() => {
    if (!running) return;
    setLoaded(true);
    const timer = setTimeout(() => {
      if (step === states.length - 1) setJob((value) => (value + 1) % jobs.length);
      setStep((step + 1) % states.length);
    }, 4500);
    return () => clearTimeout(timer);
  }, [running, step, job]);

  function selectJob(index: number) {
    setJob(index);
    setStep(0);
  }

  return (
    <section className="block-section bots" id="bots">
      <div className="wrap bot-layout">
        <div className="bot-copy">
          <div className="intro">
            <span className="eyebrow">Bots</span>
            <h2>
              Put the routine
              <br /> <em>on autopilot.</em>
            </h2>
            <p>
              Give a bot a job and a trigger. It works in the background and checks in with results
              or questions.
            </p>
          </div>
          <div className="job-list" role="group" aria-label="Bot examples">
            {jobs.map(({ name, trigger, icon: Icon }, i) => (
              <button
                type="button"
                key={name}
                aria-pressed={job === i}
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
        <div className="bot-demo" data-playing={running} ref={stage}>
          <div className="bot-scene">
            <div className="orbit" aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
            </div>
            <div
              className="bot-speech"
              aria-live={playing ? "off" : "polite"}
              key={current.name + step}
            >
              {current.updates[step]}
            </div>
            <div className="main-bot" data-state={states[step]}>
              {loaded ? (
                <KingsBot
                  state={states[step]}
                  index={job}
                  playing={running}
                  visible={visible && tabActive}
                />
              ) : (
                <BotPoster index={job} />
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
                  onClick={() => selectJob(index)}
                >
                  <BotPoster index={index} />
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
              {playing ? (
                <Pause size={14} fill="currentColor" />
              ) : (
                <Play size={14} fill="currentColor" />
              )}
            </button>
            {states.map((name, i) => (
              <button key={name} type="button" onClick={() => setStep(i)} aria-pressed={step === i}>
                {name}
              </button>
            ))}
          </div>
        </div>
      </div>
      {playing && pastBots && !dismissed && (
        <div className="bot-companion">
          <a href="#bots" aria-label="Back to the bot demo">
            <BotPoster index={job} />
            <span>Meet the bots</span>
          </a>
          <button type="button" onClick={() => setDismissed(true)} aria-label="Hide floating bot">
            <X size={14} />
          </button>
        </div>
      )}
    </section>
  );
}
