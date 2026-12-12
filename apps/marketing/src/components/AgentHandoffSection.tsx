"use client";

import { ArrowUpRight, GitFork } from "lucide-react";
import Image from "next/image";
import { useState } from "react";
import { ACP_SPEC_URL, AGENT_PROVIDERS } from "@/lib/kingscode-data";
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

export function ProviderStrip() {
  return (
    <div className="provider-strip">
      <div className="wrap">
        <span>Works with</span>
        {AGENT_PROVIDERS.map(({ id, name }) => (
          <div key={id}>
            <Image src={marks[id]} width={26} height={26} alt="" />
            {name}
          </div>
        ))}
      </div>
    </div>
  );
}

export function AgentHandoffSection() {
  const [agent, setAgent] = useState(AGENT_PROVIDERS[0]);

  return (
    <section id="agents" className="block-section agents">
      <div className="wrap">
        <div className="intro">
          <span className="eyebrow">Supported agents</span>
          <h2>Switch agents. Keep the thread.</h2>
          <p>
            Start with one agent and hand the conversation to another. KingsCode uses your existing
            subscriptions.
          </p>
        </div>
        <div className="agent-list">
          {AGENT_PROVIDERS.map((item) => (
            <button
              type="button"
              key={item.id}
              onClick={() => setAgent(item)}
              aria-pressed={item === agent}
            >
              <Image
                src={marks[item.id]}
                alt=""
                width={25}
                height={25}
                className={
                  ["codex", "opencode", "custom-acp"].includes(item.id) ? "dark:invert" : ""
                }
              />
              {item.name}
            </button>
          ))}
        </div>
        <div className="agent-detail" aria-live="polite">
          <div>
            <h3>Connect {agent.id === "custom-acp" ? "an ACP agent" : agent.name}</h3>
            <p>{agent.summary}</p>
            {agent.id === "custom-acp" ? (
              <>
                <p>{agent.installSnippet}</p>
                <a className="text-link" href={ACP_SPEC_URL}>
                  Read the ACP spec <ArrowUpRight size={15} />
                </a>
              </>
            ) : (
              <CopyCommand key={agent.id} command={agent.installSnippet} />
            )}
          </div>
          <div className="handoff">
            <span className="flex items-center gap-2 font-mono text-xs">
              <GitFork size={15} /> Example handoff to {agent.name}
            </span>
            <p key={agent.id}>{agent.handoffNote}</p>
          </div>
        </div>
      </div>
    </section>
  );
}
