"use client";

import { Check, GitBranch, Maximize2, Terminal } from "lucide-react";
import Image from "next/image";
import { useState } from "react";
import { KingsCodeCrown } from "./KingsCodeMark";

const sessions = [
  {
    name: "Claude Code",
    logo: "/claude.svg",
    branch: "feat/parallel-agents",
    file: "src/agents.ts",
    line: 24,
    before: "  return runSequentially(tasks)",
    after: [
      "  const results = await Promise.all(",
      "    tasks.map(task => runAgent(task))",
      "  )",
      "",
      "  return results",
    ],
    signature: "export async function runAll(tasks: Task[]) {",
    suite: "agents",
    tests: 12,
    time: "1.24s",
  },
  {
    name: "Codex",
    logo: "/codex.svg",
    branch: "fix/empty-search",
    file: "src/search.ts",
    line: 37,
    signature: "export function search(query: string) {",
    before: "  return index.find(query)",
    after: [
      "  const term = query.trim()",
      "  if (!term) return []",
      "",
      "  return index.find(term)",
    ],
    suite: "search",
    tests: 8,
    time: "0.86s",
  },
  {
    name: "OpenCode",
    logo: "/opencode.svg",
    branch: "perf/cache-projects",
    file: "src/projects.ts",
    line: 16,
    signature: "export async function load(id: string) {",
    before: "  return fetchProject(id)",
    after: [
      "  if (cache.has(id)) return cache.get(id)",
      "",
      "  const data = await fetchProject(id)",
      "  cache.set(id, data)",
      "  return data",
    ],
    suite: "projects",
    tests: 16,
    time: "1.06s",
  },
];

// Highlight the small, fixed TypeScript samples without loading an editor runtime.
function Code({ text }: { text: string }) {
  return text.split(/(\b\w+\b)/).map((token, i, tokens) => {
    if (/^(export|async|function|const|return|await|if)$/.test(token))
      return (
        <span className="keyword" key={i}>
          {token}
        </span>
      );
    if (/^(string|Task|Promise)$/.test(token))
      return (
        <span className="type" key={i}>
          {token}
        </span>
      );
    if (token && tokens[i + 1]?.startsWith("("))
      return (
        <span className="method" key={i}>
          {token}
        </span>
      );
    return token;
  });
}

export function BranchPreview({ onExpand }: { onExpand: () => void }) {
  const [session, setSession] = useState(sessions[0]);
  return (
    <div className="preview-stage">
      <div className="editor" role="group" aria-label="Example agent sessions">
        <div className="editor-title">
          <span className="traffic-lights" />
          <KingsCodeCrown aria-hidden="true" className="w-4" /> KingsCode
          <button type="button" aria-label="View the desktop app" onClick={onExpand}>
            <Maximize2 size={14} />
          </button>
        </div>
        <div className="session-list">
          {sessions.map((item) => (
            <button
              type="button"
              aria-pressed={item === session}
              key={item.name}
              onClick={() => setSession(item)}
            >
              <Image alt="" src={item.logo} width={17} height={17} />
              {item.name}
            </button>
          ))}
        </div>
        <div key={session.file} className="session-content" aria-live="polite">
          <div className="editor-file">
            <GitBranch size={15} />
            <span>{session.branch}</span>
            <span className="file-path">{session.file}</span>
            <span className="add-count">+{session.after.length}</span>
            <span className="del-count">−1</span>
          </div>
          <pre className="patch">
            <code>
              {[session.signature, session.before, ...session.after, "}"].map((line, index) => {
                const deleted = index === 1;
                const added = index > 1 && index <= session.after.length + 1;
                return (
                  <span key={index} className={deleted ? "deleted" : added ? "inserted" : ""}>
                    <span className="line-no">{session.line + index - (index > 1 ? 1 : 0)}</span>
                    <span className="sign">{deleted ? "−" : added ? "+" : " "}</span>
                    <Code text={line} />
                  </span>
                );
              })}
            </code>
          </pre>
          <div className="run-result">
            <div>
              <Terminal size={15} /> pnpm test {session.suite}
            </div>
            <div>
              <Check size={15} /> {session.tests} tests passed <span>{session.time}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
