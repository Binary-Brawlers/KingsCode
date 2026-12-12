"use client";

import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clock3,
  GitBranch,
  GitPullRequest,
  Globe,
  Lock,
  RotateCcw,
  ShieldCheck,
  Terminal,
  KeyRound,
  CheckCircle2,
} from "lucide-react";
import { useState } from "react";
import { KingsCodeCrown } from "./KingsCodeMark";

type ApprovalDecision = "pending" | "approved" | "always" | "declined";
type RuntimeMode = "Supervised" | "Auto-accept edits" | "Full access";

interface WorktreeScene {
  readonly id: string;
  readonly branch: string;
  readonly agent: string;
  readonly diffStat: { readonly add: number; readonly del: number };
  readonly prTitle: string;
  readonly file: string;
  readonly diffLines: readonly { readonly kind: "ctx" | "del" | "add"; readonly text: string }[];
}

const WORKTREE_SCENES: readonly WorktreeScene[] = [
  {
    id: "worktree-lock",
    branch: "fix/worktree-lock",
    agent: "Opus 4.6 High",
    diffStat: { add: 17, del: 4 },
    prTitle: "PR #142 · Idempotent worktree lock teardown",
    file: "crates/git/src/worktree.rs",
    diffLines: [
      { kind: "ctx", text: "pub fn release_worktree_lock(root: &Path) -> Result<(), GitError> {" },
      {
        kind: "del",
        text: "  if fs::metadata(&lock_path).is_ok() { fs::remove_file(&lock_path)?; }",
      },
      { kind: "add", text: "  match fs::remove_file(&lock_path) {" },
      { kind: "add", text: "    Ok(()) => Ok(())," },
      { kind: "add", text: "    Err(e) if e.kind() == ErrorKind::NotFound => Ok(())," },
      { kind: "add", text: "    Err(e) => Err(GitError::LockRelease(e))," },
      { kind: "add", text: "  }" },
    ],
  },
  {
    id: "live-preview",
    branch: "feat/live-preview",
    agent: "Antigravity · agy",
    diffStat: { add: 84, del: 12 },
    prTitle: "PR #145 · Auto-discover local dev server ports",
    file: "crates/pty/src/ports.rs",
    diffLines: [
      { kind: "ctx", text: "pub fn detect_listening_port(line: &str) -> Option<u16> {" },
      { kind: "del", text: "  parse_hardcoded_vite_port(line)" },
      { kind: "add", text: "  extract_loopback_urls(line)" },
      { kind: "add", text: "    .into_iter()" },
      { kind: "add", text: "    .find_map(|url| url.port_or_known_default())" },
      { kind: "ctx", text: "}" },
    ],
  },
  {
    id: "stripe-webhooks",
    branch: "feat/stripe-webhooks",
    agent: "Codex · high",
    diffStat: { add: 63, del: 9 },
    prTitle: "PR #88 · Verify Stripe webhook HMAC signatures",
    file: "src/webhooks/stripe.ts",
    diffLines: [
      { kind: "ctx", text: "export function verifyStripePayload(raw: Buffer, sig: string) {" },
      { kind: "del", text: "  return JSON.parse(raw.toString('utf8'));" },
      {
        kind: "add",
        text: "  const secret = readOwnerSecretFile(process.env.STRIPE_SECRET_FILE);",
      },
      { kind: "add", text: "  return stripe.webhooks.constructEvent(raw, sig, secret);" },
      { kind: "ctx", text: "}" },
    ],
  },
];

function Worktrees() {
  const [tree, setTree] = useState(WORKTREE_SCENES[0]);
  return (
    <div className="demo tree-demo">
      <div className="branches">
        {WORKTREE_SCENES.map((item) => (
          <button
            type="button"
            key={item.id}
            onClick={() => setTree(item)}
            aria-pressed={tree === item}
          >
            <GitBranch size={15} />
            <span>
              {item.branch}
              <small>{item.agent}</small>
            </span>
          </button>
        ))}
      </div>
      <div className="min-w-0">
        <div className="flex flex-wrap gap-2 pb-3">
          <span className="mr-auto">{tree.file}</span>
          <span className="text-emerald-300">+{tree.diffStat.add}</span>
          <span className="text-rose-300">−{tree.diffStat.del}</span>
        </div>
        <pre key={tree.id} className="diff">
          {tree.diffLines.map(({ text, kind }) => (
            <span key={text} className={kind}>
              {kind === "add" ? "+" : kind === "del" ? "−" : " "} {text}
            </span>
          ))}
        </pre>
        <div className="mt-4 flex items-center gap-2 text-slate-300">
          <GitPullRequest className="shrink-0 text-emerald-300" size={16} />
          {tree.prTitle}
        </div>
      </div>
    </div>
  );
}

function Approvals() {
  const [approval, setApproval] = useState<ApprovalDecision>("pending");
  const [mode, setMode] = useState<RuntimeMode>("Supervised");
  return (
    <div className="demo approval-demo">
      <div className="demo-row">
        {(["Supervised", "Auto-accept edits", "Full access"] as const).map((item) => (
          <button
            type="button"
            key={item}
            aria-pressed={mode === item}
            onClick={() => {
              setMode(item);
              setApproval(item === "Full access" ? "approved" : "pending");
            }}
          >
            {item}
          </button>
        ))}
      </div>
      <p className="my-4">
        {mode === "Supervised"
          ? "Ask before editing files or running commands."
          : mode === "Auto-accept edits"
            ? "Apply edits automatically. Ask before running commands."
            : "Run commands and edit files automatically. Changes inside .git still need approval."}
      </p>
      <div className="command-line">
        <Terminal size={16} /> cargo test -p kingscode-git -- worktree_lock
      </div>
      {approval === "pending" ? (
        <div className="demo-row mt-5">
          <button type="button" onClick={() => setApproval("declined")}>
            Decline
          </button>
          <button type="button" onClick={() => setApproval("always")}>
            Always allow
          </button>
          <button type="button" onClick={() => setApproval("approved")} className="accept">
            Approve
          </button>
        </div>
      ) : (
        <div className="demo-row mt-5">
          <span role="status">
            {approval === "declined" ? (
              "Command blocked"
            ) : (
              <span className="text-emerald-300">
                {approval === "always" && "Rule saved · "}4 tests passed
              </span>
            )}
          </span>
          <button
            type="button"
            onClick={() => {
              setMode("Supervised");
              setApproval("pending");
            }}
          >
            <RotateCcw size={14} /> Reset
          </button>
        </div>
      )}
    </div>
  );
}

function BrowserPreview() {
  const [port, setPort] = useState(5173);
  return (
    <div className="demo">
      <div className="demo-row">
        {[5173, 3000].map((value) => (
          <button
            type="button"
            key={value}
            aria-pressed={port === value}
            onClick={() => setPort(value)}
          >
            {value === 5173 ? "Vite" : "Next.js"}
          </button>
        ))}
      </div>
      <div className="command-line mt-4">
        <Globe size={15} />
        localhost:{port}
      </div>
      <div className="preview-chart" key={port}>
        <b>{port === 5173 ? "Builds this week" : "Deployments this week"}</b>
        <div>
          {(port === 5173 ? [9, 6, 8, 4, 5, 10, 8] : [4, 7, 5, 9, 6, 4, 10]).map((n, i) => (
            <i key={i} style={{ height: n * 10 + "%", animationDelay: i * 50 + "ms" }} />
          ))}
        </div>
      </div>
    </div>
  );
}

function Secret() {
  const [saved, setSaved] = useState(false);
  return (
    <div className="demo">
      <div className="demo-status">
        <Lock size={19} />
        Private request
      </div>
      <p>Claude Code needs a Stripe webhook secret to run the integration tests.</p>
      <div className="command-line">
        <KeyRound size={16} />
        {saved ? "••••••••••••••••••" : "whsec_demo_•••••3c1e"}
      </div>
      <div className="demo-row mt-5">
        <button className="accept" type="button" onClick={() => setSaved(!saved)}>
          {saved ? (
            <>
              <Check size={14} /> Saved · Reset
            </>
          ) : (
            "Save to private file"
          )}
        </button>
      </div>
    </div>
  );
}

function Resume() {
  const [running, setRunning] = useState(false);
  return (
    <div className="demo">
      <div className="demo-status">
        {running ? <CheckCircle2 size={18} /> : <Clock3 size={18} />}
        {running ? "Working again" : "Waiting for the limit to reset"}
      </div>
      <p>Codex · Add retry logic to the webhook handler</p>
      <div className="limit-track">
        <span style={{ width: running ? "100%" : "64%" }} />
      </div>
      <div className="flex justify-between font-mono text-xs">
        <span>13:20</span>
        <span>14:20</span>
      </div>
      <div className="demo-row mt-7">
        <button type="button" onClick={() => setRunning(!running)}>
          {running ? "Reset demo" : "Skip to 14:20"}
        </button>
      </div>
    </div>
  );
}

const chapters = [
  {
    name: "Worktrees",
    icon: GitBranch,
    title: "One branch for each task.",
    detail:
      "Give each agent a separate Git worktree. Pick a branch here to inspect its changes without stashing your own work.",
    scene: Worktrees,
  },
  {
    name: "Approvals",
    icon: ShieldCheck,
    title: "Decide what can run.",
    detail:
      "Set permissions per thread. Try approving a test run once, blocking it, or saving a rule for next time.",
    scene: Approvals,
  },
  {
    name: "Previews",
    icon: Globe,
    title: "Open the app beside the code.",
    detail:
      "KingsCode finds dev servers in your terminal. Switch ports to see how a preview stays with its thread.",
    scene: BrowserPreview,
  },
  {
    name: "Secrets",
    icon: KeyRound,
    title: "Keep keys out of chat.",
    detail:
      "Pass a secret through a private request. The value goes into a local file, outside the conversation. Try it with the sample key.",
    scene: Secret,
  },
  {
    name: "Auto-resume",
    icon: Clock3,
    title: "Pick up after a limit.",
    detail:
      "Let KingsCode restart a thread when your provider resets its usage limit. Skip ahead to see the thread resume.",
    scene: Resume,
  },
];

export function WorkflowSection() {
  const [index, setIndex] = useState(0);
  const { title, detail, scene: Scene, name } = chapters[index];
  return (
    <section className="block-section workflows" id="workflows">
      <div className="wrap">
        <div className="intro">
          <span className="eyebrow">Interactive workspace</span>
          <h2>Inside a coding session.</h2>
        </div>
        <div className="chapters" role="group" aria-label="Feature demos">
          {chapters.map(({ name, icon: Icon }, i) => (
            <button type="button" key={name} aria-pressed={index === i} onClick={() => setIndex(i)}>
              <Icon size={18} />
              {name}
            </button>
          ))}
        </div>
        <div className="feature-stage" data-scene={index}>
          <svg
            className="contours"
            viewBox="0 0 1200 500"
            fill="none"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {Array.from({ length: 24 }, (_, i) => (
              <path
                key={i}
                d={`M -10 ${450 + i * 7} C 250 ${370 + i * 16} 490 ${685 - i * 18} 690 ${165 + i * 10} S 1060 ${220 + i * 14} 1220 ${60 + i * 8}`}
              />
            ))}
          </svg>
          <div className="feature-description">
            <div key={title} className="scene-copy">
              <h3>{title}</h3>
              <p>{detail}</p>
            </div>
            <div className="step-controls">
              <button
                type="button"
                className="icon-button"
                aria-label="Previous feature"
                onClick={() => setIndex((index + chapters.length - 1) % chapters.length)}
              >
                <ArrowLeft size={18} />
              </button>
              <span>
                0{index + 1} / 0{chapters.length}
              </span>
              <button
                type="button"
                className="icon-button"
                aria-label="Next feature"
                onClick={() => setIndex((index + 1) % chapters.length)}
              >
                <ArrowRight size={18} />
              </button>
            </div>
          </div>
          <div className="workbench">
            <div className="bench-title">
              <KingsCodeCrown className="w-5" tone="brand" aria-hidden="true" />
              KingsCode <span>/</span> {name}
            </div>
            <Scene />
          </div>
        </div>
      </div>
    </section>
  );
}
