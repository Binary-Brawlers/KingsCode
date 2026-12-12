"use client";

import { ArrowUpRight, MessagesSquare } from "lucide-react";
import Image from "next/image";
import { useState } from "react";
import { ACP_SPEC_URL, AGENT_PROVIDERS } from "@/lib/kingscode-data";
import { KingsCodeCrown } from "./KingsCodeMark";
import { CopyCommand } from "./CopyCommand";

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
  const [agent, setAgent] = useState(AGENT_PROVIDERS[0]);

  return (
    <section id="agents" className="block-section agents">
      <div className="wrap agent-layout">
        <div className="intro">
          <span className="eyebrow">Supported agents</span>
          <h2>
            Switch agents.
            <br />
            <em>Keep the thread.</em>
          </h2>
          <p>
            Ask Claude Code to write a patch, then let Codex run the tests. Each agent picks up the
            conversation where the last one left off.
          </p>
        </div>
        <div className="handoff-visual">
          <div className="provider-map" role="group" aria-label="Select an agent">
            {AGENT_PROVIDERS.map((item) => (
              <button
                type="button"
                key={item.id}
                onClick={() => setAgent(item)}
                aria-pressed={item === agent}
              >
                <span>
                  <Image src={marks[item.id]} alt="" width={33} height={33} />
                </span>
                {item.name}
              </button>
            ))}
          </div>
          <svg
            className="connections"
            viewBox="0 0 600 134"
            fill="none"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {AGENT_PROVIDERS.map((item, index) => {
              const x = 60 + index * 120;
              const path = `M${x} 1 C ${x} 88 300 34 300 130`;
              return (
                <g key={item.id} className={item === agent ? "connected" : ""}>
                  <path d={path} vectorEffect="non-scaling-stroke" />
                  <circle cx={x} cy={3} r="3.5" />
                  {item === agent && (
                    <path
                      className="packet"
                      d={path}
                      pathLength="1"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                </g>
              );
            })}
          </svg>
          <div className="hub">
            <KingsCodeCrown aria-hidden="true" />
          </div>
          <div className="handoff" aria-live="polite">
            <span>
              <MessagesSquare size={16} /> Example reply from {agent.name}
            </span>
            <p key={agent.id}>{agent.handoffNote}</p>
          </div>
        </div>
        <div className="agent-setup">
          <h3>Connect {agent.id === "custom-acp" ? "an ACP agent" : agent.name}</h3>
          <p>{agent.summary}</p>
          {agent.id === "custom-acp" ? (
            <>
              <p className="my-3 text-sm">{agent.installSnippet}</p>
              <a className="text-link" href={ACP_SPEC_URL}>
                Read the ACP spec <ArrowUpRight size={15} />
              </a>
            </>
          ) : (
            <CopyCommand key={agent.id} command={agent.installSnippet} />
          )}
        </div>
      </div>
    </section>
  );
}
