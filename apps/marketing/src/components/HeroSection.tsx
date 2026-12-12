"use client";

import { ArrowDownToLine, ArrowRight, CirclePlay } from "lucide-react";
import { useRef } from "react";
import { HeroWorkspaceDemo } from "./HeroWorkspaceDemo";
import { useReleases } from "./ReleaseProvider";

export function HeroSection() {
  const { latest } = useReleases();
  const tour = useRef<HTMLDialogElement>(null);

  return (
    <section className="hero" aria-labelledby="headline">
      <div className="hero-intro">
        <div className="kingdom" aria-hidden="true" />
        <a className="release-link" href={latest.htmlUrl} target="_blank" rel="noreferrer">
          <span className="status-dot" />v{latest.version} is live
          <ArrowRight size={14} />
        </a>
        <h1 id="headline">
          All your coding agents.
          <br />
          <span>One workspace.</span>
        </h1>
        <p>
          Run Claude Code, Codex, and more in parallel. Review diffs, approve commands, and ship
          pull requests from one desktop app.
        </p>
        <div className="hero-actions">
          <a href="#download" className="button primary">
            <ArrowDownToLine size={18} /> Download KingsCode
          </a>
          <button
            type="button"
            className="button secondary"
            onClick={() => tour.current?.showModal()}
          >
            <CirclePlay size={19} /> Take a tour
          </button>
        </div>
      </div>
      <HeroWorkspaceDemo tour={tour} />
    </section>
  );
}
