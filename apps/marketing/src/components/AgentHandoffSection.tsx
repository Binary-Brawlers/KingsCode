"use client";

import { ArrowUpRight, MessagesSquare } from "./LineIcons";
import Image from "next/image";
import { useState } from "react";
import { ACP_SPEC_URL, AGENT_PROVIDERS } from "@/lib/kingscode-data";
import { CopyCommand } from "./CopyCommand";
import { KingsCodeCrown } from "./KingsCodeMark";

// Reuse the app's provider marks from apps/web/src/components/Icons.tsx
// and packages/provider-opencode/src/client.ts in the standalone export.
const marks: Record<string, string> = {
  claude: "/claude.svg",
  codex: "/codex.svg",
  antigravity: "/antigravity.png",
  opencode: "/opencode.svg",
  "custom-acp": "/acp.svg",
};

export function AgentHandoffSection() {
  const [selection, setSelection] = useState({ index: 0, turn: 0 });
  const agent = AGENT_PROVIDERS[selection.index];

  return (
    <section id="agents" className="block-section agents">
      <div className="wrap agent-layout">
        <div className="intro agent-intro">
          <h2>Switch agents mid-thread</h2>
          <p>
            Start a patch with Claude Code and hand it to Codex for testing. The next agent picks up
            the conversation where the last one left off.
          </p>
        </div>
        <div className="handoff-visual">
          <p className="agent-instruction">Pick an agent to try the handoff</p>
          <div className="agent-options" role="group" aria-label="Select an agent">
            {AGENT_PROVIDERS.map((item, index) => (
              <button
                type="button"
                key={item.id}
                onClick={() => setSelection(({ turn }) => ({ index, turn: turn + 1 }))}
                aria-pressed={index === selection.index}
                aria-controls="agent-reply"
              >
                <span className="agent-mark">
                  <Image src={marks[item.id]} alt="" width={26} height={26} />
                </span>
                {item.name}
              </button>
            ))}
          </div>
          <svg
            className="agent-routes"
            viewBox="0 0 500 108"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {AGENT_PROVIDERS.map((item, index) => {
              const x = (index + 0.5) * (500 / AGENT_PROVIDERS.length);
              const end = 250 + (index - 2) * 9;
              const route = `M${x} 5 V16 C${x} 74 ${end} 31 ${end} 101`;
              const selected = index === selection.index;
              return (
                <g key={item.id} className={selected ? "agent-route selected" : "agent-route"}>
                  <circle cx={x} cy="5" r="3" />
                  <path d={route} vectorEffect="non-scaling-stroke" />
                  {selected && selection.turn > 0 && (
                    <path
                      key={selection.turn}
                      className="agent-signal"
                      d={route}
                      pathLength="1"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                </g>
              );
            })}
          </svg>
          <div className="agent-junction" aria-hidden="true">
            <KingsCodeCrown />
            {selection.turn > 0 && <span key={selection.turn} className="agent-echo" />}
          </div>
          <div id="agent-reply" className="agent-reply" aria-live="polite" aria-atomic="true">
            <div key={selection.turn} data-handoff={selection.turn > 0}>
              <div className="agent-reply-header">
                <MessagesSquare size={16} aria-hidden="true" />
                <strong>{agent.name}</strong>
                <span>Example reply</span>
              </div>
              <p>{agent.handoffNote}</p>
            </div>
          </div>
        </div>
        <div className="agent-setup">
          <div className="agent-setup-body" key={agent.id}>
            <h3>Connect {agent.id === "custom-acp" ? "an ACP agent" : agent.name}</h3>
            <p>{agent.summary}</p>
            {agent.id === "custom-acp" ? (
              <>
                <p className="agent-settings-path">{agent.installSnippet}</p>
                <a className="text-link" href={ACP_SPEC_URL}>
                  Read the ACP spec <ArrowUpRight size={15} aria-hidden="true" />
                </a>
              </>
            ) : (
              <CopyCommand command={agent.installSnippet} />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
