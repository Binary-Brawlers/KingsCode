"use client";

import { ArrowDownToLine, ArrowUpRight, Play } from "lucide-react";
import { useRef } from "react";
import { ProviderStrip } from "./AgentHandoffSection";
import { BranchPreview } from "./BranchPreview";
import { HeroWorkspaceDemo } from "./HeroWorkspaceDemo";
import { useReleases } from "./ReleaseProvider";

export function HeroSection() {
  const { latest } = useReleases();
  const tour = useRef<HTMLDialogElement>(null);
  function openTour() {
    tour.current?.showModal();
  }

  return (
    <>
      <section className="hero" aria-labelledby="headline">
        <div className="wrap hero-layout">
          <div className="hero-intro">
            <a className="release-link" href={latest.htmlUrl} target="_blank" rel="noreferrer">
              <span>v{latest.version}</span> Release notes <ArrowUpRight size={14} />
            </a>
            <h1 id="headline">
              Coding agents,
              <br />
              <span>in parallel.</span>
            </h1>
            <p>
              Run Claude Code, Codex, and OpenCode in separate Git{"\u00a0"}worktrees. Review
              changes and ship pull requests from one native desktop app.
            </p>
            <div className="hero-actions">
              <a href="#download" className="button primary">
                <ArrowDownToLine size={18} /> Download KingsCode
              </a>
              <button type="button" className="button secondary" onClick={openTour}>
                <Play size={14} fill="currentColor" /> Take a tour
              </button>
            </div>
            <span className="availability">Free and open source · macOS, Windows, Linux</span>
          </div>
          <BranchPreview onExpand={openTour} />
        </div>
      </section>
      <ProviderStrip />
      <HeroWorkspaceDemo tour={tour} />
    </>
  );
}
