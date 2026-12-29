"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import { CLOUD_QUESTIONS as QUESTIONS } from "@/lib/cloud";

/*
 * Questions at a crossroads. Each arm of the signpost is a question, and its
 * answer goes up on the notice board while the town crier rings the bell.
 * The meadow is the top of an island whose rocks hang into the closing sky.
 */

export function CloudQuestions() {
  const [open, setOpen] = useState(0);
  const arms = useRef<(HTMLButtonElement | null)[]>([]);

  function move(event: KeyboardEvent) {
    const last = QUESTIONS.length - 1;
    const next = {
      ArrowDown: open === last ? 0 : open + 1,
      ArrowRight: open === last ? 0 : open + 1,
      ArrowUp: open === 0 ? last : open - 1,
      ArrowLeft: open === 0 ? last : open - 1,
      Home: 0,
      End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setOpen(next);
    arms.current[next]?.focus();
  }

  return (
    <section className="crossroads" id="questions" aria-labelledby="crossroads-title">
      <div className="crossroads-land" aria-hidden="true">
        <i className="crossroads-meadow" />
        <i className="crossroads-sails" />
        <i className="crossroads-rocks" />
      </div>
      <div className="cloud-wide">
        <h2 id="crossroads-title" data-in="">Questions</h2>
        <div className="crossroads-stage" data-in="">
          <div className="signpost" role="tablist" aria-orientation="vertical" aria-labelledby="crossroads-title" onKeyDown={move}>
            {QUESTIONS.map(({ emblem, question }, i) => (
              <button key={emblem} type="button" role="tab" id={`question-${emblem}`}
                ref={(element) => { arms.current[i] = element; }}
                aria-selected={open === i} aria-controls={`answer-${emblem}`} tabIndex={open === i ? 0 : -1}
                onClick={() => setOpen(i)}>
                <span>{question}</span>
              </button>
            ))}
          </div>
          <div className="notice">
            <div className="notice-paper">
              {QUESTIONS.map(({ emblem, question, answer }, i) => (
                <div key={emblem} role="tabpanel" id={`answer-${emblem}`} aria-labelledby={`question-${emblem}`}
                  hidden={open !== i} tabIndex={0}>
                  <i className="emblem" style={{ backgroundImage: `var(--emblem-${emblem})` }} aria-hidden="true" />
                  <h3>{question}</h3>
                  <p>{answer}</p>
                </div>
              ))}
            </div>
            {/* A new key makes the crier ring again for every answer. */}
            <i className="crier" key={open} aria-hidden="true" />
          </div>
        </div>
      </div>
    </section>
  );
}
