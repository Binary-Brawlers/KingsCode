"use client";

import { ArrowUp, ArrowUpRight, GitBranch, Terminal } from "./LineIcons";
import Image from "next/image";
import { useInView } from "framer-motion";
import { Fragment } from "react";
import { ACP_SPEC_URL, AGENT_PROVIDERS } from "@/lib/kingscode-data";
import { CopyCommand } from "./CopyCommand";
import { KingsCodeCrown } from "./KingsCodeMark";
import { useScrollStory } from "./useScrollStory";
import { CHEVRON, CLIP, Glyph, MIC } from "./WorkflowSection";
import type { Reaction } from "./KingsBot";

/*
 * "Pass the crown": one thread handed from agent to agent. On wide screens
 * the section pins and each scroll step passes the thread to the next agent;
 * the window shows the real app's "Context handoff" divider between turns.
 */

// Reuse the app's provider marks from apps/web/src/components/Icons.tsx
// and packages/provider-opencode/src/client.ts in the standalone export.
const marks: Record<string, string> = {
  claude: "/claude.svg",
  codex: "/codex.svg",
  antigravity: "/antigravity.png",
  opencode: "/opencode.svg",
  "custom-acp": "/acp.svg",
};

const WORKED = ["41s", "1m 12s", "58s", "36s", "49s"];
const REACTIONS: readonly Reaction[] = AGENT_PROVIDERS.map((_, i) => (i ? "Relay" : "Handoff") as Reaction);
const HANDOFF = "M7 7h13l-4-4M17 17H4l4 4";

// These marks are drawn dark; flip them on the section's dark surfaces.
const darkMarks = new Set(["codex", "opencode", "custom-acp"]);

function Mark({ id, size }: { id: string; size: number }) {
  return (
    <Image src={marks[id]} alt="" width={size} height={size}
      className={darkMarks.has(id) ? "mark-invert" : undefined} />
  );
}

// One real tool row per agent, so each turn reads like the app's timeline.
const TOOL_ROWS: Record<string, string> = {
  claude: "pnpm bench search · 840 ms per keystroke",
  codex: "pnpm test search · 31 passed, 0 failed",
  antigravity: "Opened preview localhost:5173 · results.png",
  opencode: "git diff main -- src/search/index.ts",
  "custom-acp": "pnpm test search/rename · 1 passed",
};

export function AgentHandoffSection() {
  const total = AGENT_PROVIDERS.length;
  const { section, track, index, pinned, jump } = useScrollStory(total, REACTIONS);
  const agent = AGENT_PROVIDERS[index];
  // Fetch the night landscape only as the section approaches.
  const near = useInView(section, { once: true, margin: "1200px 0px" });

  return (
    <section id="agents" className="block-section agents handoff" ref={section} data-pinned={pinned} data-near={near}>
      <div className="handoff-track" ref={track} style={{ ["--steps" as string]: total }}>
        <div className="handoff-pin">
          <div className="wrap handoff-grid">
            {/* One sentence, split across opposite corners with the thread between. */}
            <h2 className="handoff-title">
              <span className="say">Hand the thread</span>
              <span className="roll">
                <span className="sr-only">to {agent.name}</span>
                <span className="strip" aria-hidden="true" style={{ transform: `translateY(${-index * 1.06}em)` }}>
                  {AGENT_PROVIDERS.map((item) => <i key={item.id}>to {item.name}.</i>)}
                </span>
              </span>
            </h2>

            <div className="handoff-side">
              <p className="handoff-lede">
                Start a patch with Claude Code and hand it to Codex for testing. Each agent picks up
                the conversation where the last one left off.
              </p>
              <div className="agent-marks" role="group" aria-label="Pass the thread to an agent"
                style={{ ["--at" as string]: index }}>
                <span className="crown-marker" aria-hidden="true">
                  <KingsCodeCrown tone="brand" />
                </span>
                {AGENT_PROVIDERS.map((item, i) => (
                  <button type="button" key={item.id} aria-pressed={i === index} aria-label={item.name}
                    title={item.name} data-reaction={pinned ? undefined : REACTIONS[i]} onClick={() => jump(i)}>
                    <Mark id={item.id} size={26} />
                  </button>
                ))}
              </div>
              <div className="connect" key={agent.id}>
                <p>
                  <b>Connect {agent.id === "custom-acp" ? "an ACP agent" : agent.name}.</b> {agent.summary}
                </p>
                {agent.id === "custom-acp" ? (
                  <div className="connect-acp">
                    <span>{agent.installSnippet}</span>
                    <a className="text-link" href={ACP_SPEC_URL}>
                      Read the ACP spec <ArrowUpRight size={15} aria-hidden="true" />
                    </a>
                  </div>
                ) : (
                  <CopyCommand command={agent.installSnippet} />
                )}
              </div>
            </div>

            <div className="handoff-window">
              <div className="kc-app solo" aria-label="A KingsCode thread passed between agents">
                <div className="kc-main">
                  <div className="kc-header">
                    <span className="badge fn">FN</span>
                    <span className="crumb">fieldnotes</span>
                    <span className="sep">/</span>
                    <b>Speed up search in large notebooks</b>
                    <span className="branch"><GitBranch size={12} /> perf/search-index</span>
                  </div>
                  <div className="handoff-thread">
                    <div className="handoff-turns">
                      <div className="kc-user">Search lags in large notebooks. Find out why and fix it.</div>
                      {AGENT_PROVIDERS.map((item, i) => i <= index && (
                        <Fragment key={item.id}>
                          {i > 0 && (
                            <div className="kc-divider" data-fresh={i === index}>
                              <span className="rule" />
                              <Glyph d={HANDOFF} size={12} />
                              <b>Context handoff</b>
                              <span className="ends">
                                <Mark id={AGENT_PROVIDERS[i - 1].id} size={12} /> {AGENT_PROVIDERS[i - 1].name}
                                <span className="arrow">→</span>
                                <Mark id={item.id} size={12} /> {item.name}
                              </span>
                              <span className="rule" />
                            </div>
                          )}
                          <div className="handoff-turn" data-fresh={i === index}>
                            <div className="kc-worked">
                              Worked for {WORKED[i]} <Glyph d={CHEVRON} size={12} />
                            </div>
                            <div className="kc-tool">
                              <Terminal size={14} />
                              <span className="mono">{TOOL_ROWS[item.id]}</span>
                            </div>
                            <p className="kc-assistant">{item.handoffNote}</p>
                          </div>
                        </Fragment>
                      ))}
                    </div>
                  </div>
                  <div className="kc-composer">
                    <span className="placeholder">Ask anything. @ files, $ skills, / commands</span>
                    <div className="kc-composer-bar">
                      <Glyph d={CLIP} />
                      <span className="model" key={agent.id}>
                        <Mark id={agent.id} size={13} /> {agent.name}
                      </span>
                      <Glyph d={MIC} />
                      <span className="send" aria-hidden="true"><ArrowUp size={13} /></span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
