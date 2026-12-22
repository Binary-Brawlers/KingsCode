"use client";

import {
  ArrowUp,
  Check,
  Clock3,
  GitBranch,
  GitPullRequest,
  Globe,
  KeyRound,
  LayoutPanelLeft,
  Lock,
  Monitor,
  RotateCcw,
  ShieldCheck,
  Terminal,
} from "./LineIcons";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { KingsCodeCrown } from "./KingsCodeMark";
import type { Reaction } from "./KingsBot";
import { useScrollStory } from "./useScrollStory";

/*
 * "How a session works" follows one task through five chapters. The chapter
 * lines on the left are the navigation; the real three-pane app sits beside
 * them, large and running off the page edge, and a camera pans and zooms to
 * the part of the app each chapter is about. On wide screens the section pins
 * and each chapter takes a share of the scroll (see useScrollStory).
 */

const TASK = "Add CSV export to invoices";

type Status = "Working" | "Approval" | "Request" | "Waiting" | "Done";

/* Small glyphs the shared icon set does not have, drawn in the same line style. */
export function Glyph({ d, size = 14 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
const SEARCH = "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm9 3-4-4";
const FOLDER = "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z";
const COMPOSE = "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z";
export const CLIP = "m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7";
export const MIC = "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Zm7 9a7 7 0 0 1-14 0m7 7v3";
const WRENCH = "M14.7 6.3a4 4 0 0 0 5 5L22 14l-8 8-2.3-2.3a4 4 0 0 0-5-5L4 12l8-8Z";
export const CHEVRON = "m9 6 6 6-6 6";
const DOC = "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Zm0 0v5h5";

function ClaudeMark({ size = 14 }: { size?: number }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/claude.svg" width={size} height={size} alt="" aria-hidden="true" />;
}

/* A tiny TypeScript highlighter, enough for the diff. */
const TOKEN = /("[^"]*"|\b(?:import|from|export|function|const|return)\b|\b[A-Z]\w*\b|\b\w+(?=\())/g;
function highlight(source: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of source.matchAll(TOKEN)) {
    const [text] = match;
    const at = match.index ?? 0;
    if (at > last) out.push(source.slice(last, at));
    const kind = text.startsWith('"') ? "s"
      : /^(import|from|export|function|const|return)$/.test(text) ? "k"
      : /^[A-Z]/.test(text) ? "t" : "f";
    out.push(<i key={at} className={`tk-${kind}`}>{text}</i>);
    last = at + text.length;
  }
  if (last < source.length) out.push(source.slice(last));
  return out;
}

function UserTurn({ children }: { children: ReactNode }) {
  return <div className="kc-user">{children}</div>;
}

function Worked({ time }: { time: string }) {
  return (
    <div className="kc-worked">
      Worked for {time} <Glyph d={CHEVRON} size={12} />
    </div>
  );
}

/* ── Chat column, one scene per chapter ─────────────────────────────────── */

function WorktreeScene() {
  return (
    <div className="kc-scene">
      <UserTurn>
        Add a CSV export button to the invoices page, then run the web tests.
      </UserTurn>
      <div className="kc-tool">
        <GitBranch size={14} />
        <span>Created worktree <code>feat/invoice-export</code></span>
      </div>
      <Worked time="1m 48s" />
      <p className="kc-assistant">
        Added the export to <span className="kc-file">InvoicesPage.tsx</span>:
      </p>
      <ul className="kc-list">
        <li>Put an <code>Export CSV</code> button in the page header.</li>
        <li>Each row has the invoice number, customer and formatted total.</li>
      </ul>
      <p className="kc-assistant">The full diff is open on the right, ready for a pull request.</p>
    </div>
  );
}

type Decision = "pending" | "approved" | "always" | "declined";

function ApprovalScene() {
  const [decision, setDecision] = useState<Decision>("pending");
  const [more, setMore] = useState(false);
  const reset = () => {
    setDecision("pending");
    setMore(false);
  };
  return (
    <div className="kc-scene">
      <UserTurn>Run the invoice tests</UserTurn>
      <div className="kc-worked">Working for 6s</div>
      <div className="kc-tool">
        <Terminal size={14} />
        <span>Running pnpm</span>
      </div>
      <div className="kc-call">
        <div className="kc-tool">
          <Glyph d={WRENCH} />
          <span className="mono">Run pnpm --filter web test invoices</span>
        </div>
        <pre className="kc-raw">
          <span className="label">Raw input</span>
          {`{\n  "command": "pnpm --filter web test invoices"\n}`}
        </pre>
        <p className="kc-rule">
          Project rule pattern: <code>execute: pnpm --filter web test</code>
        </p>
        {decision === "pending" ? (
          <div className="kc-approval">
            <span className="waiting"><ShieldCheck size={13} /> Waiting for approval</span>
            <span className="dot">·</span>
            <button type="button" data-reaction="Decline" onClick={() => setDecision("declined")}>Decline</button>
            <button type="button" className="strong" data-reaction="Approve" onClick={() => setDecision("approved")}>
              Approve
            </button>
            {more ? (
              <button type="button" data-reaction="Approve" onClick={() => setDecision("always")}>
                Always allow for this project
              </button>
            ) : (
              <button type="button" data-reaction="Permission" onClick={() => setMore(true)}>More</button>
            )}
          </div>
        ) : (
          <div className="kc-approval" role="status">
            {decision === "declined" ? (
              <span className="declined">Declined. Send a message to redirect the agent.</span>
            ) : (
              <span className="approved">
                <Check size={13} /> {decision === "always" ? "Rule saved · " : ""}24 passed, 0 failed
              </span>
            )}
            <button type="button" data-reaction="Reset" onClick={reset}><RotateCcw size={12} /> Reset</button>
          </div>
        )}
      </div>
    </div>
  );
}

const SERVERS = {
  5173: { label: "Vite", cmd: "pnpm --filter web dev", ready: "VITE v7 ready in 312 ms", app: "apps/web" },
  3000: { label: "Next.js", cmd: "pnpm --filter admin dev", ready: "▲ Next.js ready in 1.8s", app: "apps/admin" },
} as const;
type Port = keyof typeof SERVERS;

function PreviewScene({ port, setPort }: { port: Port; setPort: (port: Port) => void }) {
  const server = SERVERS[port];
  return (
    <div className="kc-scene">
      <UserTurn>Start the web app so I can check the button.</UserTurn>
      <div className="kc-term" aria-label="Terminal">
        <div><span className="cwd">~/storefront</span> {server.cmd}</div>
        <div className="ok">{server.ready}</div>
        <div>  ➜  Local:   <span className="link">http://localhost:{port}/</span></div>
      </div>
      <div className="kc-tool">
        <Globe size={14} />
        <span>Preview opened on <code>localhost:{port}</code></span>
        <span className="kc-seg" role="group" aria-label="Dev server">
          {([5173, 3000] as const).map((value) => (
            <button type="button" key={value} aria-pressed={port === value} data-reaction="Preview"
              onClick={() => setPort(value)}>
              {SERVERS[value].label}
            </button>
          ))}
        </span>
      </div>
    </div>
  );
}

function SecretScene() {
  const [saved, setSaved] = useState(false);
  return (
    <div className="kc-scene">
      <p className="kc-assistant">
        The payment tests need a <code>STRIPE_TEST_KEY</code>. I’ve sent a private request so
        the value never enters this chat.
      </p>
      <div className="kc-request">
        <div className="kc-request-head">
          <Lock size={14} /> Private request
          <span>Not shared with the model</span>
        </div>
        <div className="kc-field">
          <KeyRound size={14} />
          <span className="mono">STRIPE_TEST_KEY</span>
          <span className="value mono">{saved ? "••••••••••••••••" : "sk_test_•••••3c1e"}</span>
        </div>
        <div className="kc-request-actions">
          {saved ? (
            <>
              <span className="approved"><Check size={13} /> Saved to a private local file</span>
              <button type="button" data-reaction="Reset" onClick={() => setSaved(false)}>
                <RotateCcw size={12} /> Reset
              </button>
            </>
          ) : (
            <button type="button" className="primary" data-reaction="Secure" onClick={() => setSaved(true)}>
              Save to private file
            </button>
          )}
        </div>
      </div>
      <div className="kc-tool">
        <Glyph d={WRENCH} />
        <span>The agent sees <code>STRIPE_TEST_KEY={saved ? "[withheld]" : "…"}</code></span>
      </div>
    </div>
  );
}

function ResumeScene({ resumed, setResumed }: { resumed: boolean; setResumed: (value: boolean) => void }) {
  return (
    <div className="kc-scene">
      <Worked time="1m 02s" />
      <p className="kc-assistant">Tests pass locally. Running the type checker before I open the pull request.</p>
      <div className="kc-tool">
        <Terminal size={14} />
        <span className="mono">pnpm typecheck</span>
      </div>
      <div className="kc-limit">
        <Clock3 size={14} />
        <span>
          {resumed ? "Usage limit reset. Resumed at 14:20." : "Usage limit reached. Resumes automatically at 14:20."}
        </span>
        <button type="button" data-reaction={resumed ? "Reset" : "Resume"} onClick={() => setResumed(!resumed)}>
          {resumed ? <><RotateCcw size={12} /> Reset</> : "Skip to 14:20"}
        </button>
      </div>
      {resumed && (
        <>
          <Worked time="2m 14s" />
          <div className="kc-pr">
            <GitPullRequest size={15} />
            <div>
              <b>#318 Add CSV export to invoices</b>
              <span>feat/invoice-export → main · +{ADDED} −{REMOVED} · checks passed</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* ── Right panel: the app's Diff panel, or the browser preview ─────────── */

type Line = readonly ["ctx" | "add" | "del", string];
const CHANGES: readonly Line[] = [
  ["add", 'import { downloadCsv } from "./downloadCsv";'],
  ["add", 'import { formatMoney } from "./money";'],
  ["ctx", 'import { useInvoices } from "./useInvoices";'],
  ["ctx", ""],
  ["ctx", "export function InvoicesPage() {"],
  ["ctx", "  const invoices = useInvoices();"],
  ["add", ""],
  ["add", "  function exportCsv() {"],
  ["add", "    const rows = invoices.map((invoice) => ["],
  ["add", "      invoice.number,"],
  ["add", "      invoice.customer,"],
  ["add", "      formatMoney(invoice.total),"],
  ["add", "    ]);"],
  ["add", '    downloadCsv("invoices.csv", rows);'],
  ["add", "  }"],
  ["ctx", ""],
  ["ctx", "  return ("],
  ["del", '    <Page title="Invoices">'],
  ["add", "    <Page"],
  ["add", '      title="Invoices"'],
  ["add", "      action={<Button onClick={exportCsv}>Export CSV</Button>}"],
  ["add", "    >"],
  ["ctx", "      <InvoiceTable rows={invoices} />"],
  ["ctx", "    </Page>"],
  ["ctx", "  );"],
  ["ctx", "}"],
];
const count = (skip: Line[0], end = CHANGES.length) =>
  CHANGES.slice(0, end).filter(([kind]) => kind !== skip).length;
const only = (wanted: Line[0]) => CHANGES.filter(([kind]) => kind === wanted).length;
const ADDED = only("add");
const REMOVED = only("del");
// Removed lines are numbered in the old file, the rest in the new one.
const DIFF = CHANGES.map(([kind, text], i) => ({
  kind, text, n: count(kind === "del" ? "add" : "del", i + 1),
}));

function DiffPanel() {
  return (
    <>
      <div className="kc-panel-bar">
        <span className="tab"><Glyph d={DOC} size={12} /> Diff</span>
        <span className="add">+</span>
      </div>
      <div className="kc-panel-tools">
        <span>Changes ⌄</span>
        <span className="muted">vs</span>
        <span>Automatic ⌄</span>
        <span className="stat"><i className="plus">+{ADDED}</i> <i className="minus">−{REMOVED}</i></span>
      </div>
      <div className="kc-file-row">
        <span className="file-dot" aria-hidden="true" /> apps/web/src/InvoicesPage.tsx
        <span className="stat"><i className="plus">+{ADDED}</i> <i className="minus">−{REMOVED}</i></span>
      </div>
      <div className="kc-diff-body">
        {DIFF.map(({ n, kind, text }, i) => (
          <div key={i} className={`row ${kind}`}>
            <span className="ln">{n}</span>
            <code>{highlight(text)}</code>
          </div>
        ))}
      </div>
    </>
  );
}

function BrowserPanel({ port }: { port: Port }) {
  return (
    <>
      <div className="kc-panel-bar">
        <span className="tab muted"><Glyph d={DOC} size={12} /> Diff</span>
        <span className="tab"><Globe size={12} /> localhost:{port}</span>
        <span className="add">+</span>
      </div>
      <div className="kc-browser" key={port}>
        <div className="kc-url">
          <Globe size={12} /> http://localhost:{port}/ <span className="ok">200</span>
        </div>
        <div className="kc-page">
          <div className="page-nav">
            <b>Invoices</b>
            <span>{SERVERS[port].app}</span>
            <span className="page-button">Export CSV</span>
          </div>
          <ul>
            <li><i className="on" />INV-1042 Northwind <em>$1,240.00</em></li>
            <li><i className="on" />INV-1041 Alder Studio <em>$860.00</em></li>
            <li><i />INV-1040 Field &amp; Co <em>$2,115.50</em></li>
            <li><i className="on" />INV-1039 Marlow <em>$430.00</em></li>
          </ul>
        </div>
      </div>
    </>
  );
}

/* ── Chapters ────────────────────────────────────────────────────────────── */

/** Where the camera looks in each chapter, in app pixels (the app is 1240 × 780). */
interface Focus { x: number; y: number; w: number; h: number }
const APP = { w: 1240, h: 780 };

interface Chapter {
  readonly line: string;
  readonly detail: string;
  readonly reaction: Reaction;
  readonly status: Status;
  readonly composer: { readonly placeholder: string; readonly working: boolean };
  readonly focus: Focus;
}

const DEFAULT_PROMPT = "Ask anything. @ files, $ skills, / commands";

const CHAPTERS: readonly Chapter[] = [
  {
    line: "A branch of its own.",
    detail: "Every thread gets its own Git worktree, so an agent never touches your checkout, or another agent’s.",
    reaction: "Branch",
    status: "Working",
    composer: { placeholder: DEFAULT_PROMPT, working: false },
    focus: { x: 236, y: 0, w: 1004, h: 780 },
  },
  {
    line: "Commands you approve.",
    detail: "In Supervised mode you read each command before it runs. Approve it once, decline it, or save a rule for the project.",
    reaction: "Permission",
    status: "Approval",
    composer: { placeholder: "Send a message to decline and redirect the agent", working: true },
    focus: { x: 236, y: 250, w: 584, h: 530 },
  },
  {
    line: "A preview beside the code.",
    detail: "KingsCode spots dev servers in the terminal and opens the preview next to the thread that started it.",
    reaction: "Preview",
    status: "Working",
    composer: { placeholder: DEFAULT_PROMPT, working: true },
    focus: { x: 380, y: 60, w: 860, h: 720 },
  },
  {
    line: "Keys that stay out of chat.",
    detail: "Agents ask for secrets through a private request. The value goes into a local file, never into the conversation.",
    reaction: "Private",
    status: "Request",
    composer: { placeholder: DEFAULT_PROMPT, working: true },
    focus: { x: 236, y: 300, w: 584, h: 480 },
  },
  {
    line: "Work that resumes itself.",
    detail: "When your provider resets its usage limit, the thread restarts on its own and finishes the pull request.",
    reaction: "Wait",
    status: "Waiting",
    composer: { placeholder: DEFAULT_PROMPT, working: false },
    focus: { x: 0, y: 300, w: 820, h: 480 },
  },
];

const REACTIONS = CHAPTERS.map((chapter) => chapter.reaction);

const OTHER_THREADS = [
  { badge: "ST", project: "storefront", title: "Fix cart total rounding" },
  { badge: "FN", project: "fieldnotes", title: "Import notes from Markdown" },
  { badge: "AG", project: "api-gateway", title: "Verify Stripe webhook signatures" },
] as const;

function ThreadCard({ badge, project, title, status, current }: {
  badge: string;
  project: string;
  title: string;
  status?: Status;
  current?: boolean;
}) {
  const label = !status || status === "Done" ? "now" : status;
  return (
    <div className="kc-thread" data-current={current}>
      <div className="row">
        <span className={`badge ${badge.toLowerCase()}`}>{badge}</span>
        <span className="project">{project}</span>
        <span className="when" data-status={label}>
          {label === "Approval" && <ShieldCheck size={11} />}
          {label}
        </span>
      </div>
      <b>{title}</b>
      <div className="row meta">
        <Monitor size={12} />
        <span>KingsCode Local</span>
        <span className="agent"><ClaudeMark size={11} /></span>
      </div>
    </div>
  );
}

/** Fit a focus rectangle into the stage: returns the camera's scale and offset. */
function frame(focus: Focus, stage: { w: number; h: number }) {
  const scale = Math.min(1.3, Math.min(stage.w / focus.w, stage.h / focus.h) * 0.94);
  const x = stage.w / 2 - (focus.x + focus.w / 2) * scale;
  const y = stage.h / 2 - (focus.y + focus.h / 2) * scale;
  return `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${scale.toFixed(4)})`;
}

export function WorkflowSection() {
  const total = CHAPTERS.length;
  const { section, track, index, pinned, jump } = useScrollStory(total, REACTIONS);
  const [resumed, setResumed] = useState(false);
  const [port, setPort] = useState<Port>(5173);
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  // The camera fits each chapter's focus into the stage, so track its size.
  useLayoutEffect(() => {
    const element = stage.current!;
    const measure = () => setSize({ w: element.clientWidth, h: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const chapter = CHAPTERS[index];
  const finished = index === total - 1 && resumed;
  const status: Status = finished ? "Done" : chapter.status;
  const composer = finished ? { placeholder: DEFAULT_PROMPT, working: false } : chapter.composer;
  // On phones the overview shows the thread first, rather than shrinking
  // both the thread and diff into an unreadably narrow split view.
  const focus = index === 0 && size.w < 520
    ? { x: 236, y: 0, w: 584, h: 780 }
    : chapter.focus;
  const camera = size.w ? frame(focus, size) : undefined;

  return (
    <section className="block-section session" id="workflows" ref={section} data-pinned={pinned}>
      <div className="session-track" ref={track} style={{ ["--chapters" as string]: total }}>
        <div className="session-pin">
          <div className="session-copy">
            <h2>How a session works</h2>
            <ol className="session-lines">
              {CHAPTERS.map((item, i) => (
                <li key={item.line} data-active={i === index}>
                  <button type="button" aria-current={i === index ? "step" : undefined}
                    data-reaction={pinned ? undefined : item.reaction} onClick={() => jump(i)}>
                    {item.line}
                  </button>
                  <div className="session-detail" aria-hidden={i !== index}>
                    <p>{item.detail}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>

          <div className="session-stage" ref={stage}>
            <div className="kc-camera" style={{ transform: camera, width: APP.w, height: APP.h }}>
              <div className="kc-app" aria-label="KingsCode desktop app">
                <aside className="kc-sidebar" aria-label="Threads">
                  <div className="kc-brand">
                    <LayoutPanelLeft size={14} />
                    <KingsCodeCrown className="w-3.5" tone="mono" aria-hidden="true" />
                    KingsCode
                  </div>
                  <div className="kc-search">
                    <Glyph d={SEARCH} /> Search
                    <span className="tools"><Glyph d={FOLDER} /><Glyph d={COMPOSE} /></span>
                  </div>
                  <div className="kc-threads">
                    <ThreadCard badge="ST" project="storefront" title={TASK} status={status} current />
                    {OTHER_THREADS.map((thread) => <ThreadCard key={thread.title} {...thread} />)}
                  </div>
                  <div className="kc-groups">
                    {status !== "Done" && <span className="kc-group">Working <b>1</b></span>}
                    <span className="kc-group">Settled <b>{status === "Done" ? 4 : 3}</b></span>
                  </div>
                </aside>

                <div className="kc-main">
                  <div className="kc-header">
                    <span className="badge st">ST</span>
                    <span className="crumb">storefront</span>
                    <span className="sep">/</span>
                    <b>{TASK}</b>
                  </div>
                  <div className="kc-stack">
                    {CHAPTERS.map((item, i) => (
                      <div key={item.line} className="kc-slot" data-active={i === index} inert={i !== index}>
                        {i === 0 && <WorktreeScene />}
                        {i === 1 && <ApprovalScene />}
                        {i === 2 && <PreviewScene port={port} setPort={setPort} />}
                        {i === 3 && <SecretScene />}
                        {i === 4 && <ResumeScene resumed={resumed} setResumed={setResumed} />}
                      </div>
                    ))}
                  </div>
                  <div className="kc-composer">
                    <span className="placeholder">{composer.placeholder}</span>
                    <div className="kc-composer-bar">
                      <Glyph d={CLIP} />
                      <span className="model"><ClaudeMark size={13} /> Opus 5.5 High</span>
                      <Glyph d={MIC} />
                      <span className={composer.working ? "send stop" : "send"} aria-hidden="true">
                        {composer.working ? <i /> : <ArrowUp size={13} />}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="kc-panel" aria-label={index === 2 ? "Browser preview" : "Diff"}>
                  {index === 2 ? <BrowserPanel port={port} /> : <DiffPanel />}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
