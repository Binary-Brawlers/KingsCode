"use client";

import { motion, useScroll, useTransform, type MotionStyle } from "framer-motion";
import { ArrowDownToLine, ArrowRight } from "./LineIcons";
import { useRef } from "react";
import { HeroWorkspaceDemo } from "./HeroWorkspaceDemo";
import { useReleases } from "./ReleaseProvider";
import { SendToDesktop } from "./SendToDesktop";

export function HeroSection() {
  const { latest } = useReleases();
  const heroRef = useRef<HTMLElement>(null);

  const { scrollYProgress } = useScroll({
    target: heroRef,
    offset: ["start start", "end start"],
  });
  // The smaller layout shifts the landscape as the visitor scrolls.
  const kingdomY = useTransform(scrollYProgress, [0, 1], ["23%", "33%"]);
  const windowScale = useTransform(scrollYProgress, [0, 0.35], [0.985, 1]);

  return (
    <section ref={heroRef} className="hero" aria-labelledby="headline">
      <div className="hero-intro">
        <motion.div
          className="kingdom"
          aria-hidden="true"
          style={{ "--kingdom-y": kingdomY } as MotionStyle}
        />
        <a className="release-link" href={latest.htmlUrl} target="_blank" rel="noreferrer">
          See what’s new in {latest.version}
          <ArrowRight size={14} />
        </a>
        <h1 id="headline">
          Run every coding agent
          <br />
          in one native workspace
        </h1>
        <p>
          Use Claude Code, Codex and others at the same time. Review changes, approve commands and
          merge pull requests.
        </p>
        <div className="hero-actions">
          <a href="#download" className="button primary hero-download">
            <ArrowDownToLine size={18} /> Download KingsCode
          </a>
          <SendToDesktop />
          <a href="#workflows" className="button secondary">
            See an example task
          </a>
        </div>
        <p className="hero-note">Free and open source for macOS, Windows and Linux.</p>
      </div>
      <HeroWorkspaceDemo windowScale={windowScale} />
    </section>
  );
}
