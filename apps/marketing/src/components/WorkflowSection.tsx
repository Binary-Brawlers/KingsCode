"use client";

import {
  ArrowUp,
  Check,
  GitBranch,
  Globe,
  LayoutPanelLeft,
  Monitor,
  RotateCcw,
  ShieldCheck,
  Terminal,
} from "./LineIcons";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { setSiteAct } from "@/lib/bot-act";
import { botAt, sceneAt, screenAt, stepAt, steps, STILLS, wordsAt } from "@/lib/build";
import { glide } from "@/lib/glide";
import { KingsCodeCrown } from "./KingsCodeMark";
import type { BotAct } from "./KingsBot";

/*
 * "One task, start to finish." A pixel tower is built beside the real app as
 * one task moves from plan to merge. The scroll drives the scene directly (see
 * lib/build.ts); React only hears about it when the step changes. Without
 * motion, each step is a still and the stones are its buttons.
 */

const TASK = "Add CSV export to invoices";
const DEFAULT_PROMPT = "Ask anything. @ files, $ skills, / commands";

type Status = "Working" | "Approval" | "Plan" | "Done";
type Decision = "pending" | "approved" | "always" | "declined";

/* Small glyphs the shared icon set does not have, drawn in the same line style. */
export function Glyph({ d, size = 14 }: { d: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}
const SEARCH = "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm9 3-4-4";
const FOLDER = "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z";
const COMPOSE = "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z";
export const CLIP =
  "m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7";
const WRENCH = "M14.7 6.3a4 4 0 0 0 5 5L22 14l-8 8-2.3-2.3a4 4 0 0 0-5-5L4 12l8-8Z";
export const CHEVRON = "m9 6 6 6-6 6";
const DOC = "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Zm0 0v5h5";

function ClaudeMark({ size = 14 }: { size?: number }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/claude.svg" width={size} height={size} alt="" aria-hidden="true" />;
}

/* A tiny TypeScript highlighter, enough for the diff. */
const TOKEN =
  /("[^"]*"|\b(?:import|from|export|function|const|return)\b|\b[A-Z]\w*\b|\b\w+(?=\())/g;
function highlight(source: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of source.matchAll(TOKEN)) {
    const [text] = match;
    const at = match.index ?? 0;
    if (at > last) out.push(source.slice(last, at));
    const kind = text.startsWith('"')
      ? "s"
      : /^(import|from|export|function|const|return)$/.test(text)
        ? "k"
        : /^[A-Z]/.test(text)
          ? "t"
          : "f";
    out.push(
      <i key={at} className={`tk-${kind}`}>
        {text}
      </i>,
    );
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

/* ── Chat column, one scene per step ────────────────────────────────────── */

function Tool({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="kc-tool">
      {icon}
      <span>{children}</span>
    </div>
  );
}

const PlanScene = memo(function PlanScene() {
  return (
    <div className="kc-scene">
      <UserTurn>Add a CSV export to the invoices page. Show me the plan first.</UserTurn>
      <Worked time="21s" />
      <div className="kc-plan">
        <div className="kc-plan-head">
          <span>Plan</span> <b>{TASK}</b>
        </div>
        <ol>
          <li>
            Add a small <code>downloadCsv.ts</code> helper
          </li>
          <li>Put an Export CSV button in the page header</li>
          <li>Include the number, customer and formatted total</li>
          <li>Test empty lists and names with commas</li>
        </ol>
      </div>
      <p className="kc-assistant">Ready when you are. I haven’t changed any files yet.</p>
    </div>
  );
});

const CopyScene = memo(function CopyScene() {
  return (
    <div className="kc-scene">
      <UserTurn>Looks right. Go ahead.</UserTurn>
      <Tool icon={<GitBranch size={14} />}>
        Created worktree <code>feat/invoice-export</code>
      </Tool>
      <Tool icon={<Terminal size={14} />}>
        Brought over <code>.env</code> and <code>node_modules</code>
      </Tool>
      <p className="kc-assistant">
        I’m working in my own copy of <code>storefront</code>. Your files, and your other threads,
        stay as they are.
      </p>
    </div>
  );
});

const HELPERS = [
  ["CSV helper", "/claude.svg", "Done"],
  ["Export button", "/codex.svg", "Working"],
  ["Edge-case tests", "/opencode.svg", "Working"],
] as const;

const HelpersScene = memo(function HelpersScene() {
  return (
    <div className="kc-scene">
      <UserTurn>Split it up so it goes faster.</UserTurn>
      <div className="kc-worked">Working for 48s</div>
      <p className="kc-assistant">
        I’ve handed out three parts. Each one works in its own thread and reports back here.
      </p>
      <ul className="kc-helpers">
        {HELPERS.map(([name, mark, state]) => (
          <li key={name}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={mark} width={15} height={15} alt="" aria-hidden="true" />
            <b>{name}</b>
            <span data-state={state}>{state}</span>
          </li>
        ))}
      </ul>
    </div>
  );
});

function ApprovalScene({
  decision,
  decide,
}: {
  decision: Decision;
  decide: (decision: Decision) => void;
}) {
  const [more, setMore] = useState(false);
  return (
    <div className="kc-scene">
      <UserTurn>Run the invoice tests</UserTurn>
      <div className="kc-worked">Working for 6s</div>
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
            <span className="waiting">
              <ShieldCheck size={13} /> Waiting for approval
            </span>
            <span className="dot">·</span>
            <button type="button" onClick={() => decide("declined")}>
              Decline
            </button>
            <button type="button" className="strong" onClick={() => decide("approved")}>
              Approve
            </button>
            {more ? (
              <button type="button" onClick={() => decide("always")}>
                Always allow for this project
              </button>
            ) : (
              <button type="button" onClick={() => setMore(true)}>
                More
              </button>
            )}
          </div>
        ) : (
          <div className="kc-approval" role="status">
            {decision === "declined" ? (
              <span className="declined">Declined. Send a message to redirect the agent.</span>
            ) : (
              <span className="approved">
                <Check size={13} /> {decision === "always" ? "Rule saved · " : ""}24 passed, 0
                failed
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                decide("pending");
                setMore(false);
              }}
            >
              <RotateCcw size={12} /> Reset
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

const BrowserScene = memo(function BrowserScene() {
  return (
    <div className="kc-scene">
      <UserTurn>Check that the button really works.</UserTurn>
      <Worked time="34s" />
      <Tool icon={<Globe size={14} />}>
        Opened <code>localhost:5173/invoices</code>
      </Tool>
      <Tool icon={<Globe size={14} />}>
        Clicked <code>Export CSV</code>
      </Tool>
      <Tool icon={<Check size={14} />}>
        Downloaded <code>invoices.csv</code>, 4 rows
      </Tool>
      <p className="kc-assistant">It works. The totals in the file match the ones on the page.</p>
    </div>
  );
});

/** The app's own words for going back: before, while rewound, and after trying again. */
function UndoScene({ phase, revert }: { phase: number; revert: () => void }) {
  return (
    <div className="kc-scene" key={phase}>
      {phase === 0 && (
        <>
          <UserTurn>Show whole dollars in the export.</UserTurn>
          <Worked time="19s" />
          <p className="kc-assistant">
            Done. The file now rounds every total to the nearest dollar.
          </p>
          <div className="kc-rewind">
            <p>Rewind chat to before this message. Your prompt returns to the composer.</p>
            <div>
              <button type="button" onClick={revert}>
                Revert and keep changes
              </button>
              <button type="button" className="primary" onClick={revert}>
                Revert files too
              </button>
            </div>
          </div>
        </>
      )}
      {phase === 1 && (
        <>
          <Tool icon={<RotateCcw size={14} />}>
            Back to before “Show whole dollars in the export.”
          </Tool>
          <p className="kc-assistant">
            The files are back too. Your message is in the composer, ready to change.
          </p>
        </>
      )}
      {phase === 2 && (
        <>
          <UserTurn>Keep the cents, and add a currency column.</UserTurn>
          <Worked time="23s" />
          <p className="kc-assistant">
            Done. Totals keep their cents, and each row now has its currency.
          </p>
        </>
      )}
    </div>
  );
}

function MergeScene({ merged, merge }: { merged: boolean; merge: () => void }) {
  return (
    <div className="kc-scene">
      <div className="kc-pull">
        <h4>
          {TASK} <span>#318</span>
        </h4>
        <p>
          <code>feat/invoice-export</code> into <code>main</code>
        </p>
        <ul className="kc-helpers">
          <li>
            <Check size={14} />
            <b>Tests</b>
            <span data-state="Done">24 passed</span>
          </li>
          <li>
            <Check size={14} />
            <b>Type check</b>
            <span data-state="Done">Passed</span>
          </li>
          <li>
            <Check size={14} />
            <b>Review</b>
            <span data-state="Done">Approved</span>
          </li>
        </ul>
        {merged ? (
          <span className="kc-merged" role="status">
            <GitBranch size={14} /> Merged into main
          </span>
        ) : (
          <button type="button" className="primary" onClick={merge}>
            Merge now
          </button>
        )}
      </div>
    </div>
  );
}

/* ── Right panel: the app's Diff panel, or the agent's browser ─────────── */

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
  kind,
  text,
  n: count(kind === "del" ? "add" : "del", i + 1),
}));

const DiffPanel = memo(function DiffPanel() {
  return (
    <>
      <div className="kc-panel-bar">
        <span className="tab">
          <Glyph d={DOC} size={12} /> Diff
        </span>
        <span className="add">+</span>
      </div>
      <div className="kc-panel-tools">
        <span>Changes ⌄</span>
        <span className="muted">vs</span>
        <span>Automatic ⌄</span>
        <span className="stat">
          <i className="plus">+{ADDED}</i> <i className="minus">−{REMOVED}</i>
        </span>
      </div>
      <div className="kc-file-row">
        <span className="file-dot" aria-hidden="true" /> apps/web/src/InvoicesPage.tsx
        <span className="stat">
          <i className="plus">+{ADDED}</i> <i className="minus">−{REMOVED}</i>
        </span>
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
});

const OTHER_THREADS = [
  { badge: "ST", project: "storefront", title: "Fix cart total rounding", time: "18m" },
  { badge: "FN", project: "fieldnotes", title: "Import notes from Markdown", time: "1h" },
  { badge: "AG", project: "api-gateway", title: "Verify Stripe webhook signatures", time: "3h" },
] as const;

function ThreadCard({
  badge,
  project,
  title,
  status,
  current,
  time = "now",
}: {
  badge: string;
  project: string;
  title: string;
  status?: Status;
  current?: boolean;
  time?: string;
}) {
  const label = !status || status === "Done" ? time : status;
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
        <span className="agent">
          <ClaudeMark size={11} />
        </span>
      </div>
    </div>
  );
}

const EmptyPanel = memo(function EmptyPanel() {
  return (
    <>
      <div className="kc-panel-bar">
        <span className="tab">
          <Glyph d={DOC} size={12} /> Diff
        </span>
      </div>
      <p className="kc-empty">No changes yet</p>
    </>
  );
});

const BrowserPanel = memo(function BrowserPanel() {
  return (
    <>
      <div className="kc-panel-bar">
        <span className="tab muted">
          <Glyph d={DOC} size={12} /> Diff
        </span>
        <span className="tab">
          <Globe size={12} /> localhost:5173
        </span>
      </div>
      <div className="kc-browser">
        <div className="kc-url">
          <Globe size={12} /> http://localhost:5173/invoices <span className="ok">200</span>
        </div>
        <div className="kc-page">
          <div className="page-nav">
            <b>Invoices</b>
            <span>apps/web</span>
            <span className="page-button">Export CSV</span>
          </div>
          <ul>
            <li>
              <i className="on" />
              INV-1042 Northwind <em>$1,240.00</em>
            </li>
            <li>
              <i className="on" />
              INV-1041 Alder Studio <em>$860.00</em>
            </li>
            <li>
              <i />
              INV-1040 Field &amp; Co <em>$2,115.50</em>
            </li>
            <li>
              <i className="on" />
              INV-1039 Marlow <em>$430.00</em>
            </li>
          </ul>
        </div>
      </div>
    </>
  );
});

/* ── The scene ──────────────────────────────────────────────────────────── */

/** The parts of the app a window has room for. */
type Frame = "list" | "chat" | "panel" | "split";
const wide: readonly Frame[] = ["list", "list", "list", "list", "split", "list", "split"];
const narrow: readonly Frame[] = ["chat", "chat", "chat", "chat", "panel", "chat", "chat"];
/** How wide each frame is drawn before it is scaled to the window, in app pixels. */
const DRAWN: Record<Frame, number> = { list: 860, chat: 540, panel: 520, split: 960 };

/** Fits a complete app into the window: whole title bar, whole message box, nothing cut off. */
function frameFor(step: number, { w, h }: { w: number; h: number }) {
  const frame = (w > 840 ? wide : narrow)[step];
  const scale = Math.min(1.25, w / DRAWN[frame], h / 560);
  return {
    frame,
    style: {
      transform: `scale(${scale.toFixed(4)})`,
      width: Math.ceil(w / scale),
      height: Math.ceil(h / scale),
    },
  };
}

const at = (x: number, bottom: number, w: number, h: number) =>
  ({ "--x": x, "--b": bottom, "--w": w, "--h": h }) as CSSProperties;

// Every piece of the scene, back to front: its place on the art's grid,
// counted from the middle and up from the bottom.
const PIECES: readonly (readonly [string, CSSProperties])[] = [
  ["far", at(-480, 0, 960, 131)],
  ["land", at(-480, 0, 960, 172)],
  ["bridge", at(-180, 44, 58, 20)],
  ["sign", at(-120, 46, 22, 30)],
  ["stones", at(-20, 48, 27, 20)],
  ["footing", at(-84, 48, 56, 10)],
  ["scaffold-left", at(-98, 48, 17, 116)],
  ["scaffold-right", at(-31, 48, 17, 76)],
  ["ghost-0", at(-81, 47, 51, 43)],
  ["ghost-1", at(-78, 90, 45, 38)],
  ["ghost-2", at(-78, 128, 45, 38)],
  ["ghost-3", at(-83, 168, 55, 69)],
  ["stakes", at(-88, 46, 66, 12)],
  ["easel", at(-21, 48, 23, 33)],
  ["floor-0", at(-83, 48, 54, 42)],
  ["lit-0", at(-83, 48, 54, 42)],
  ["floor-1", at(-79, 90, 46, 38)],
  ["lit-1", at(-79, 90, 46, 38)],
  ["roof", at(-84, 166, 57, 72)],
  ["floor-2", at(-81, 128, 51, 38)],
  ["lit-2", at(-81, 128, 51, 38)],
  ["crane-left", at(-123, 48, 68, 174)],
  ["crane-right", at(-43, 48, 60, 158)],
  ["gate-shut", at(-27, 46, 36, 28)],
  ["gate-open", at(-27, 46, 16, 46)],
  ["cart", at(9, 44, 32, 24)],
];
const art = (name: string) =>
  ({
    "--day": `url(/site/${name}-day.webp)`,
    "--night": `url(/site/${name}-night.webp)`,
  }) as CSSProperties;

/** Puts one frame of the building site on the page. */
function painter(view: HTMLElement) {
  const piece = (name: string) => view.querySelector<HTMLElement>(`[data-piece="${name}"]`)!;
  const cache = new Map<string, HTMLElement>();
  const get = (name: string) => {
    if (!cache.has(name)) cache.set(name, piece(name));
    return cache.get(name)!;
  };
  const write = (
    name: string,
    key: "opacity" | "clipPath" | "transform" | "height",
    value: string,
  ) => {
    const { style } = get(name);
    if (style[key] !== value) style[key] = value;
  };
  const fade = (name: string, value: number) => write(name, "opacity", value.toFixed(2));
  const raise = (name: string, value: number) =>
    write(
      name,
      "clipPath",
      `inset(${((1 - Math.max(0, Math.min(1, value))) * 100).toFixed(2)}% -20% 0 -20%)`,
    );
  const all = (selector: string) => [...view.querySelectorAll<HTMLElement>(selector)];
  const stones = all(".build-stones button");
  const words = all(".build-step");
  const screens = all(".build-screen");
  const shades = all(".build-shade");
  const clouds = all(".build-clouds i");
  // The drawing is one line of chalk going up through all four floors.
  const CHALK = [
    [0, 43],
    [43, 38],
    [81, 38],
    [119, 71],
  ];

  return (progress: number, approved: boolean, cell: number) => {
    const scene = sceneAt(progress, approved);
    const { built, lift } = scene;
    raise("stakes", scene.drawn * 6);
    fade("stakes", scene.drawing);
    fade("easel", scene.drawing);
    raise("footing", scene.ground);
    raise("sign", scene.sign);
    raise("stones", scene.stones);
    raise("scaffold-left", scene.scaffold);
    raise("scaffold-right", scene.scaffoldRight);
    raise("crane-left", scene.cranes);
    raise("crane-right", scene.secondCrane);
    raise("floor-0", built[0]);
    raise("floor-1", built[1]);
    raise("floor-2", built[2]);
    raise("roof", built[3]);
    write("floor-2", "transform", `translateY(${(-24 * lift * cell).toFixed(1)}px)`);
    write("lit-2", "transform", `translateY(${(-24 * lift * cell).toFixed(1)}px)`);
    CHALK.forEach(([from, size], n) => {
      raise(`ghost-${n}`, (scene.drawn * 190 - from) / size);
      const needed = n === 2 ? built[2] < 1 || lift > 0.001 : built[n] < 1;
      write(`ghost-${n}`, "opacity", needed ? "1" : "0");
    });
    scene.lit.forEach((value, n) => fade(`lit-${n}`, value));
    fade("gate-shut", approved ? 0 : scene.gate);
    fade("gate-open", approved ? scene.gate : 0);
    fade("cart", Math.min(scene.cart, scene.cartIn * 4));
    write(
      "cart",
      "transform",
      `translateX(${(((1 - scene.cartIn) * 70 - (approved ? 24 : 0)) * cell).toFixed(1)}px)`,
    );
    write("bridge", "clipPath", `inset(-20% ${((1 - scene.bridge) * 100).toFixed(2)}% -20% 0)`);
    for (const [side, rope, crane] of [
      ["left", scene.leftRope, scene.cranes],
      ["right", scene.rightRope, scene.secondCrane],
    ] as const) {
      fade(`hook-${side}`, Math.max(0, crane * 6 - 5));
      write(`rope-${side}`, "height", `${(rope * cell).toFixed(1)}px`);
      write(`block-${side}`, "transform", `translateY(${(rope * cell).toFixed(1)}px)`);
      fade(`block-${side}`, scene.hauling);
    }
    clouds.forEach((cloud, i) => {
      cloud.style.transform = `translateX(${(-progress * (3 + i * 2) * cell).toFixed(1)}px)`;
    });
    // Words drift up and hand over to the next, as they would on a page.
    words.forEach((element, i) => {
      const { shown, drift } = wordsAt(progress, i);
      const { style } = element;
      style.visibility = shown > 0.01 ? "visible" : "hidden";
      style.opacity = shown.toFixed(3);
      style.transform = `translateY(${(-drift * 22).toFixed(1)}px)`;
    });
    // Each screen of the app slides up over the last, which sinks back a little.
    // The next one waits just below, already drawn, so nothing is built mid-scroll.
    screens.forEach((element, i) => {
      const shown = screenAt(progress, i);
      const covered = i < screens.length - 1 ? screenAt(progress, i + 1) : 0;
      const { style } = element;
      style.visibility = covered < 1 && progress > i - 1.2 ? "visible" : "hidden";
      style.transform = `translateY(${((1 - shown) * 101 - covered * 9).toFixed(2)}%)`;
      shades[i].style.opacity = (covered * 0.6).toFixed(3);
    });
    stones.forEach((stone, i) => {
      const value = Math.max(0, Math.min(1, progress - i)).toFixed(3);
      if (stone.style.getPropertyValue("--fill") !== value)
        stone.style.setProperty("--fill", value);
    });
  };
}

/** One stone of the progress row: solid, or only drawn. */
function Stone({ kind }: { kind: "drawn" | "gold" | "blue" }) {
  if (kind === "drawn") {
    let d = "";
    for (let x = 0; x < 26; x += 3) d += `M${x} 0h2v1h-2zM${x} 8h2v1h-2z`;
    for (let y = 0; y < 9; y += 3) d += `M0 ${y}h1v2h-1zM25 ${y}h1v2h-1z`;
    return (
      <svg viewBox="0 0 26 9" data-kind={kind} aria-hidden="true">
        <path d={d} fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 26 9" data-kind={kind} aria-hidden="true">
      <path className="face" d="M0 0h26v9H0z" />
      <path className="shine" d="M0 0h26v1H1v8H0z" />
      <path className="shade" d="M25 1h1v8H1V8h24z" />
    </svg>
  );
}

// Screens that never change are made once, so React can skip them.
const PLAN = <PlanScene />;
const COPY = <CopyScene />;
const HELPERS_SCENE = <HelpersScene />;
const BROWSER = <BrowserScene />;

/** The whole app as it looks at one step, drawn once and moved as one piece. */
const AppScreen = memo(function AppScreen({
  step,
  active,
  status,
  busy,
  typed,
  placeholder,
  fit,
  children,
}: {
  step: number;
  active: boolean;
  status: Status;
  busy: boolean;
  typed?: string;
  placeholder: string;
  fit?: ReturnType<typeof frameFor>;
  children: ReactNode;
}) {
  return (
    <div className="build-screen" data-step={step} data-frame={fit?.frame} inert={!active}>
      <div className="kc-camera" style={fit?.style}>
        <div className="kc-app">
          <aside className="kc-sidebar" aria-label="Threads">
            <div className="kc-brand">
              <LayoutPanelLeft size={14} />
              <KingsCodeCrown className="w-3.5" tone="mono" aria-hidden="true" />
              KingsCode
            </div>
            <div className="kc-search">
              <Glyph d={SEARCH} /> Search
              <span className="tools">
                <Glyph d={FOLDER} />
                <Glyph d={COMPOSE} />
              </span>
            </div>
            <div className="kc-threads">
              <ThreadCard badge="ST" project="storefront" title={TASK} status={status} current />
              {OTHER_THREADS.map((thread) => (
                <ThreadCard key={thread.title} {...thread} />
              ))}
            </div>
            <div className="kc-groups">
              {status !== "Done" && (
                <span className="kc-group">
                  Working <b>{step === 2 ? 3 : 1}</b>
                </span>
              )}
              <span className="kc-group">
                Settled <b>{status === "Done" ? 4 : 3}</b>
              </span>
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
              <div className="kc-slot" data-active="true">
                {children}
              </div>
            </div>
            <div className="kc-composer">
              <span className={typed ? "typed" : "placeholder"}>{typed ?? placeholder}</span>
              <div className="kc-composer-bar">
                <Glyph d={CLIP} />
                <span className="model">
                  <ClaudeMark size={13} /> Opus 5.6 High
                </span>
                <span className={busy ? "send stop" : "send"} aria-hidden="true">
                  {busy ? <i /> : <ArrowUp size={13} />}
                </span>
              </div>
            </div>
          </div>

          <div className="kc-panel" aria-label={step === 4 ? "Agent’s browser" : "Diff"}>
            {step === 4 ? <BrowserPanel /> : step < 2 ? <EmptyPanel /> : <DiffPanel />}
          </div>
        </div>
      </div>
      <i className="build-shade" />
    </div>
  );
});

// What the bot performs at each step, one act after another.
const ACTS: readonly (readonly BotAct[])[] = [
  ["Reading", "Nodding"],
  ["Showing", "Nodding"],
  ["Conducting", "Directing"],
  ["Asking", "Waiting"],
  ["Searching", "Presenting"],
  ["Rewinding", "Nodding"],
  ["Stamping", "Presenting"],
];

const MORE = [
  [
    "key",
    "Keys stay out of the chat",
    "When an agent needs a secret, it asks in a private card. The value goes into a file on your computer.",
  ],
  [
    "hourglass",
    "Limits don’t lose your place",
    "If you hit a usage limit, the thread can wait for the reset and carry on by itself.",
  ],
  [
    "crate",
    "Bring your past sessions",
    "Import the Claude Code and Codex sessions you’ve already had in a project’s folder.",
  ],
  [
    "fork",
    "Try it two ways",
    "Fork a thread at any point and take the same conversation in another direction.",
  ],
] as const;

export function WorkflowSection() {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const [reduced, setReduced] = useState(true);
  const [still, setStill] = useState(STILLS[0]);
  const [step, setStep] = useState(0);
  const [undo, setUndo] = useState(0);
  const [merged, setMerged] = useState(false);
  const [decision, setDecision] = useState<Decision>("pending");
  const [passed, setPassed] = useState(false);
  const [seen, setSeen] = useState(false);
  const [beat, setBeat] = useState(0);
  const [size, setSize] = useState({ w: 0, h: 0, stacked: false });
  // Scrolling on takes the answer as yes, so the tower can carry on.
  const answer: Decision =
    passed && (decision === "pending" || decision === "declined") ? "approved" : decision;
  const approved = answer === "approved" || answer === "always";
  const allow = useRef(approved);
  const repaint = useRef<() => void>(null);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const paint = painter(stage.current!);
    const bot = stage.current!.querySelector<HTMLElement>(".build-bot")!;
    let cell = 2;
    let shift = 0;
    const measure = () => {
      const style = getComputedStyle(stage.current!);
      cell = parseFloat(style.getPropertyValue("--c")) || 2;
      shift = parseFloat(style.getPropertyValue("--shift")) || 0;
    };
    measure();
    function show(progress: number) {
      paint(progress, allow.current || progress >= 3.86, cell);
      bot.style.transform = `translateX(${((botAt(progress).spot + shift) * cell).toFixed(1)}px)`;
      setStep(stepAt(progress));
      setUndo(progress < 5.24 ? 0 : progress < 5.74 ? 1 : 2);
      setMerged(progress > 6.6);
      setPassed(progress >= 3.86);
      if (progress < 3) setDecision("pending");
    }
    const resize = () => {
      measure();
      repaint.current?.();
    };
    window.addEventListener("resize", resize);
    if (reduced) {
      repaint.current = () => show(still);
      show(still);
      return () => window.removeEventListener("resize", resize);
    }
    const run = glide(track.current!, stage.current!, (progress, distance, past) => {
      // The drawing already begins while the site comes into view.
      const arriving = Math.max(0, Math.min(1, distance));
      show(progress * steps.length - arriving * 0.45);
      // Another section directs the bot as soon as this one has scrolled past.
      setSeen(distance < 0.6 && !past);
    });
    repaint.current = run.refresh;
    return () => {
      run.stop();
      window.removeEventListener("resize", resize);
    };
  }, [reduced, still]);
  useEffect(() => {
    allow.current = approved;
    repaint.current?.();
  }, [approved]);

  useEffect(() => {
    setBeat(0);
    if (!seen) return;
    const timer = setInterval(() => setBeat((value) => value + 1), 4200);
    return () => clearInterval(timer);
  }, [seen, step, answer, merged, undo]);
  useEffect(() => {
    if (!seen) return;
    if (step === 3 && approved) return setSiteAct(beat ? "Nodding" : "Stamping");
    if (step === 3 && answer === "declined") return setSiteAct(beat ? "Waiting" : "Declining");
    if (step === 6 && merged) return setSiteAct(beat % 2 ? "Presenting" : "Celebrating");
    setSiteAct(ACTS[step][beat % ACTS[step].length]);
  }, [seen, step, beat, approved, answer, merged]);

  // Each step's part of the app is fitted into the window.
  useLayoutEffect(() => {
    const element = view.current!;
    const measure = () =>
      setSize({
        w: element.clientWidth,
        h: element.clientHeight,
        stacked: !window.matchMedia("(min-width: 64rem)").matches,
      });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /** Goes to a point in the story: whole numbers are the starts of steps. */
  function goTo(point: number) {
    if (reduced) return setStill(point);
    const range = track.current!.offsetHeight - stage.current!.offsetHeight;
    window.scrollTo({
      top:
        track.current!.getBoundingClientRect().top +
        window.scrollY +
        (point / steps.length) * range,
      behavior: "smooth",
    });
  }
  const visit = (index: number) => goTo(reduced ? STILLS[index] : index + 0.5);

  // Kept between renders, so a screen that stays the same is skipped.
  const fits = useMemo(() => steps.map((_, i) => frameFor(i, size)), [size]);
  const waiting = answer === "pending";
  const screens: readonly {
    status?: Status;
    busy?: boolean;
    typed?: string;
    placeholder?: string;
    scene: ReactNode;
  }[] = [
    { status: "Plan", scene: PLAN },
    { scene: COPY },
    { busy: true, scene: HELPERS_SCENE },
    {
      status: waiting ? "Approval" : "Working",
      busy: waiting,
      placeholder: waiting ? "Send a message to decline and redirect the agent" : DEFAULT_PROMPT,
      scene: <ApprovalScene decision={answer} decide={setDecision} />,
    },
    { scene: BROWSER },
    {
      typed: undo === 1 ? "Show whole dollars in the export." : undefined,
      scene: <UndoScene phase={undo} revert={() => goTo(reduced ? 5.6 : 5.56)} />,
    },
    {
      status: merged ? "Done" : "Working",
      scene: <MergeScene merged={merged} merge={() => goTo(6.97)} />,
    },
  ];

  return (
    <section className="block-section build" id="workflows">
      <div className="build-track" ref={track}>
        <div className="build-stage" ref={stage} data-bar="page">
          <div className="build-clouds" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
          <div className="build-world" aria-hidden="true">
            {PIECES.map(([name, place]) => (
              <i key={name} data-piece={name} style={{ ...place, ...art(name) }} />
            ))}
            {(["left", "right"] as const).map((side) => (
              <span key={side} className="build-hook" data-piece={`hook-${side}`} data-side={side}>
                <b data-piece={`rope-${side}`} />
                <i data-piece={`block-${side}`} style={art("block")} />
              </span>
            ))}
          </div>
          <div className="build-bot" aria-hidden="true">
            <span
              className="build-pose"
              style={{ backgroundImage: `url(/site/pose-${step}.webp)` }}
            />
          </div>

          <div className="build-copy">
            <h2>One task, start to finish.</h2>
            <div className="build-stones" role="group" aria-label="Steps">
              {steps.map(({ title }, i) => (
                <button
                  key={title}
                  type="button"
                  data-state={i < step || merged ? "done" : i === step ? "now" : "next"}
                  aria-label={`Step ${i + 1}: ${title}`}
                  aria-current={i === step ? "step" : undefined}
                  onClick={() => visit(i)}
                >
                  <Stone kind="drawn" />
                  <Stone kind="gold" />
                  <Stone kind="blue" />
                </button>
              ))}
            </div>
            <div className="build-steps">
              {steps.map(({ title, detail }, i) => (
                <div key={title} className="build-step" data-on={i === step}>
                  <p className="sr-only">
                    Step {i + 1} of {steps.length}
                  </p>
                  <h3>{title}</h3>
                  <p>{detail}</p>
                  {steps[i + 1] && (
                    <button type="button" onClick={() => visit(i + 1)}>
                      Next: <b>{steps[i + 1].title}</b>
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="build-window" ref={view} role="group" aria-label="KingsCode desktop app">
            {screens.map(
              (
                { status = "Working", busy = false, typed, placeholder = DEFAULT_PROMPT, scene },
                i,
              ) => (
                <AppScreen
                  key={steps[i].title}
                  step={i}
                  active={i === step}
                  status={status}
                  busy={busy}
                  typed={typed}
                  placeholder={placeholder}
                  fit={size.w && !size.stacked ? fits[i] : undefined}
                >
                  {scene}
                </AppScreen>
              ),
            )}
          </div>
        </div>
      </div>

      <div className="wrap build-more">
        <h3>And in every session</h3>
        <ul>
          {MORE.map(([name, title, text]) => (
            <li key={name}>
              <i style={art(name)} aria-hidden="true" />
              <h4>{title}</h4>
              <p>{text}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
