"use client";

import {
  Check,
  Clock3,
  GitBranch,
  KeyRound,
  ShieldCheck,
  GitPullRequest,
  Globe,
  Lock,
  RotateCcw,
  Terminal,
} from "lucide-react";
import { useState } from "react";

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
    <article className="feature wide">
      <GitBranch className="feature-icon" aria-hidden="true" />
      <h3>Give each task its own branch</h3>
      <p>
        Run agents in separate Git worktrees. Switch threads to review the diff and check the pull
        request without stashing your work.
      </p>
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
    </article>
  );
}

function Approvals() {
  const [approval, setApproval] = useState<ApprovalDecision>("pending");
  const [mode, setMode] = useState<RuntimeMode>("Supervised");
  return (
    <article className="feature wide">
      <ShieldCheck className="feature-icon" aria-hidden="true" />
      <h3>Set permissions per thread</h3>
      <p>
        Decide when an agent needs your approval. Try a test run below to see how the permissions
        work.
      </p>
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
    </article>
  );
}

export function CapabilitiesBento() {
  const [saved, setSaved] = useState(false);
  const [resumed, setResumed] = useState(false);
  const [port, setPort] = useState(5173);
  return (
    <section id="workflows" className="block-section">
      <div className="wrap">
        <div className="intro">
          <span className="eyebrow">Features</span>
          <h2>From prompt to pull request.</h2>
          <p>
            Try the interactive examples below to see how KingsCode handles branches, permissions,
            and previews.
          </p>
        </div>
        <div className="features">
          <Worktrees />
          <Approvals />
          <article className="feature">
            <Globe className="feature-icon" aria-hidden="true" />
            <h3>Preview your app</h3>
            <p>
              Start a server in the terminal. KingsCode finds the port and opens a browser beside
              the code.
            </p>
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
              <div className="command-line mt-3">
                <Globe size={15} /> localhost:{port}
              </div>
            </div>
          </article>
          <article className="feature">
            <KeyRound className="feature-icon" aria-hidden="true" />
            <h3>Keep secrets out of chat</h3>
            <p>
              Respond to an agent’s request for a key in a private card. The value goes into an
              owner-only file.
            </p>
            <div className="demo">
              <div className="command-line mb-3">
                <Lock size={15} />
                {saved ? "••••••••••••••••••" : "whsec_demo_•••••3c1e"}
              </div>
              <button type="button" onClick={() => setSaved(!saved)}>
                {saved ? (
                  <>
                    <Check size={14} /> Saved · Reset
                  </>
                ) : (
                  "Save to private file"
                )}
              </button>
            </div>
          </article>
          <article className="feature">
            <Clock3 className="feature-icon" aria-hidden="true" />
            <h3>Resume after limits</h3>
            <p>
              Ask KingsCode to pick up a thread when your usage limit resets, even if you restart
              the app.
            </p>
            <div className="demo">
              <div className="mb-3 flex items-center gap-2">
                <span
                  className={`size-2 rounded-full ${resumed ? "bg-emerald-300" : "bg-amber-300"}`}
                />
                {resumed ? "Running again" : "Limited until 14:20"}
              </div>
              <button type="button" onClick={() => setResumed(!resumed)}>
                {resumed ? "Reset demo" : "Skip to 14:20"}
              </button>
            </div>
          </article>
        </div>
      </div>
    </section>
  );
}
