"use client";

import {
  ArrowUpIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  ChartBarIcon,
  CheckIcon,
  FileTextIcon,
  FolderIcon,
  GearSixIcon,
  GitDiffIcon,
  GitPullRequestIcon,
  MagnifyingGlassIcon,
  NotePencilIcon,
  PaperclipIcon,
  PlusIcon,
  RecordIcon,
  ShieldCheckIcon,
  SidebarSimpleIcon,
  TerminalWindowIcon,
  type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { motion, type MotionStyle, type MotionValue } from "framer-motion";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ADDED, CLOSING, demoAt, LENGTH, MOMENTS, type Demo } from "@/lib/demo";
import { KingsCodeCrown } from "./KingsCodeMark";

const ICON = {
  panel: SidebarSimpleIcon,
  search: MagnifyingGlassIcon,
  folder: FolderIcon,
  compose: NotePencilIcon,
  back: CaretLeftIcon,
  down: CaretDownIcon,
  terminal: TerminalWindowIcon,
  file: FileTextIcon,
  diff: GitDiffIcon,
  up: ArrowUpIcon,
  plus: PlusIcon,
  check: CheckIcon,
  shield: ShieldCheckIcon,
  pull: GitPullRequestIcon,
  gear: GearSixIcon,
  issue: RecordIcon,
  chart: ChartBarIcon,
} satisfies Record<string, PhosphorIcon>;

const THREADS = [
  { project: "fieldnotes", tag: "FN", title: "Speed up search", agent: "Claude Code", logo: "claude", time: "now", reaction: "Search" },
  { project: "storefront", tag: "ST", title: "Fix refund totals", agent: "Codex", logo: "codex", time: "2m", reaction: "Permission" },
  { project: "storefront", tag: "ST", title: "Check the shipping change", agent: "OpenCode", logo: "opencode", time: "6m", reaction: "Branch" },
];

const STATUS = { working: "Working", approval: "Approval", done: "Done" };
type Status = keyof typeof STATUS;

/** What the visitor has done with Codex's request. */
type Answer = "none" | "running" | "passed" | "declined";

type Line = readonly [kind: "" | "add" | "del", number: number, code: string];
const SEARCH: readonly Line[] = [
  ["", 12, "export function search(query: string) {"],
  ["del", 13, "  return notes.filter((note) =>"],
  ["del", 14, "    note.text.includes(query)"],
  ["del", 15, "  );"],
  ["add", 13, "  return index.find(query);"],
  ["", 14, "}"],
  ["", 15, ""],
  ["add", 16, "const index = buildIndex(notes);"],
  ["add", 17, ""],
  ["add", 18, "// Only the note that changed."],
  ["add", 19, "onNoteChanged((note) => {"],
  ["add", 20, "  index.update(note);"],
  ["add", 21, "});"],
];
const REFUND: readonly Line[] = [
  ["", 30, "export function refundTotal(order: Order) {"],
  ["del", 31, "  return order.items.sum((item) =>"],
  ["del", 32, "    item.price * item.quantity);"],
  ["add", 31, "  const items = order.items.sum((item) =>"],
  ["add", 32, "    item.price * item.returned);"],
  ["add", 33, ""],
  ["add", 34, "  return items + order.shipping;"],
  ["", 35, "}"],
];
const SHIPPING: readonly Line[] = [
  ["", 48, "  return ("],
  ["", 49, "    <Summary>"],
  ["", 50, "      <Items order={order} />"],
  ["add", 51, "      <Shipping"],
  ["add", 52, "        cost={order.shipping}"],
  ["add", 53, "        arrives={order.arrives}"],
  ["add", 54, "      />"],
  ["", 55, "      <Total order={order} />"],
  ["", 56, "    </Summary>"],
  ["", 57, "  );"],
];

const TOKENS = /(\/\/.*$|\b(?:export|function|return|const)\b|\w+(?=\()|<\/?[A-Z]\w*)/;
function colour(code: string): ReactNode {
  return code.split(TOKENS).map((part, i) =>
    i % 2 === 0 ? part : (
      <span key={i} data-token={part.startsWith("//") ? "note" : /^(export|function|return|const)$/.test(part) ? "key" : "name"}>
        {part}
      </span>
    ));
}

/** Plays the ten seconds once, and only while enough of the window is on screen. */
function usePlayback(ref: RefObject<HTMLDivElement | null>) {
  const [time, setTime] = useState(0);
  useEffect(() => {
    const element = ref.current!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let elapsed = 0;
    let since = 0;
    let timer: number | undefined;

    function play() {
      const moment = MOMENTS.find((at) => at > elapsed);
      if (moment === undefined) return;
      since = performance.now();
      timer = window.setTimeout(() => {
        timer = undefined;
        elapsed = moment;
        setTime(moment);
        play();
      }, (moment - elapsed) * 1000);
    }
    function pause() {
      if (timer === undefined) return;
      window.clearTimeout(timer);
      timer = undefined;
      elapsed += (performance.now() - since) / 1000;
    }
    const observer = new IntersectionObserver(([entry]) => {
      element.toggleAttribute("data-seen", entry.isIntersecting);
      if (reduced.matches) {
        pause();
        elapsed = LENGTH;
        setTime(LENGTH);
        return;
      }
      // A window taller than the screen can never show very much of itself.
      const enough = Math.min(entry.boundingClientRect.height * 0.45, window.innerHeight * 0.6);
      if (entry.intersectionRect.height < enough) pause();
      else if (timer === undefined) play();
    }, { threshold: Array.from({ length: 21 }, (_, i) => i / 20) });
    observer.observe(element);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [ref]);
  return time;
}

function Spinner() {
  return <i className="live-spinner" aria-hidden="true" />;
}

function Tag({ thread }: { thread: number }) {
  const { tag } = THREADS[thread];
  return <i className="live-tag" data-tag={tag} aria-hidden="true">{tag}</i>;
}

function Logo({ thread }: { thread: number }) {
  const { logo } = THREADS[thread];
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={`/${logo}.svg`} alt="" width={15} height={15} data-ink={logo !== "claude"} />;
}

/** One thing an agent did: what, to which file or command, and how it went. */
function Did({ icon: IconComp, verb, code, children, late }: {
  icon: PhosphorIcon; verb: string; code: string; children?: ReactNode; late?: boolean;
}) {
  return (
    <div className={late ? "live-did live-in" : "live-did"}>
      <IconComp size={16} aria-hidden="true" />
      <span>{verb}</span>
      <code>{code}</code>
      {children}
    </div>
  );
}

function Count({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="live-count">
      <span>+{added}</span>
      {removed > 0 && <span>−{removed}</span>}
    </span>
  );
}

function SearchThread({ demo }: { demo: Demo }) {
  return (
    <>
      <p className="live-you">Search lags in large notebooks. Find out why and fix it.</p>
      <Did icon={ICON.file} verb="Read" code="src/search/index.ts" />
      <Did icon={ICON.terminal} verb="Ran" code="pnpm bench search"><small>840 ms per keystroke</small></Did>
      <p>Every keystroke rescans the whole notebook. I’m moving search onto an index that updates as notes change.</p>
      <Did icon={ICON.compose} verb="Edited" code="src/search/index.ts"><Count added={1 + demo.added} removed={3} /></Did>
      {demo.bench !== "waiting" && (
        <Did icon={ICON.terminal} verb={demo.bench === "running" ? "Running" : "Ran"} code="pnpm bench search" late>
          {demo.bench === "done" && <small>12 ms per keystroke</small>}
        </Did>
      )}
      {demo.words > 0 && <p>{CLOSING.split(" ").slice(0, demo.words).join(" ")}</p>}
      {demo.claude === "working"
        ? <div className="live-working"><Spinner />Working for {demo.clock}s</div>
        : <div className="live-worked">Worked for {demo.clock}s</div>}
    </>
  );
}

function RefundThread({ demo, answer, onAnswer }: { demo: Demo; answer: Answer; onAnswer: (answer: Answer) => void }) {
  const card = useRef<HTMLDivElement>(null);
  const seconds = demo.clock - 26;
  // The pressed button goes away; the keyboard stays with the request.
  function choose(next: Answer) {
    card.current?.focus({ preventScroll: true });
    onAnswer(next);
  }
  return (
    <>
      <p className="live-you">A customer returned one of two mugs and got refunded for both.</p>
      <p>The total counts every item in the order, not only the ones that came back. I’ve fixed it and added a test for a half return.</p>
      <Did icon={ICON.compose} verb="Edited" code="src/orders/refund.ts"><Count added={4} removed={2} /></Did>
      {demo.codex === "working" ? (
        <div className="live-working"><Spinner />Working for 1m {String(seconds).padStart(2, "0")}s</div>
      ) : (
        <div className="live-card live-in" ref={card} tabIndex={-1}>
          <Did icon={ICON.terminal} verb="Run" code="pnpm test refunds" />
          <div className="live-ask" data-answer={answer}>
            {answer === "none" && <><ICON.shield size={17} aria-hidden="true" />Waiting for approval</>}
            {answer === "running" && <><Spinner />Running</>}
            {answer === "passed" && <><ICON.check size={17} aria-hidden="true" />6 passed</>}
            {answer === "declined" && "Declined. The command didn’t run."}
            <span className="live-buttons">
              {answer === "none" && (
                <>
                  <button type="button" onClick={() => choose("declined")}>Decline</button>
                  <button type="button" className="live-main-button" data-reaction="Applause" onClick={() => choose("running")}>Approve</button>
                </>
              )}
              {(answer === "passed" || answer === "declined") && (
                <button type="button" className="live-quiet" onClick={() => choose("none")}>Reset</button>
              )}
            </span>
          </div>
        </div>
      )}
      {answer === "passed" && <p className="live-in">Refunds now count only what came back.</p>}
    </>
  );
}

function ShippingThread({ demo, merged, onMerge }: { demo: Demo; merged: boolean; onMerge: (merged: boolean) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const ready = demo.opencode === "done";
  function choose(next: boolean) {
    row.current?.focus({ preventScroll: true });
    onMerge(next);
  }
  return (
    <>
      <div className="live-pull" data-merged={merged}>
        <ICON.pull size={20} aria-hidden="true" />
        <div>
          <strong>Show shipping before payment <span>#214</span></strong>
          <small>1 file changed</small>
        </div>
      </div>
      <ul className="live-checks">
        <li><ICON.check size={17} aria-hidden="true" />Tests<small>31 passed</small></li>
        <li>{ready ? <ICON.check size={17} aria-hidden="true" /> : <Spinner />}Preview<small>{ready ? "Ready" : "Building"}</small></li>
        <li><ICON.check size={17} aria-hidden="true" />Review<small>Approved by you</small></li>
      </ul>
      {ready && <p className="live-in">Shipping now shows above the total, before the customer pays. Nothing else on the page moves.</p>}
      <div className="live-merge" ref={row} tabIndex={-1}>
        {merged ? (
          <>
            <span className="live-merged"><ICON.check size={17} aria-hidden="true" />Merged into main</span>
            <button type="button" className="live-quiet" onClick={() => choose(false)}>Reset</button>
          </>
        ) : (
          <>
            <button type="button" className="live-main-button" data-reaction="Applause" disabled={!ready} onClick={() => choose(true)}>Merge now</button>
            <small>into main</small>
          </>
        )}
      </div>
    </>
  );
}

function DiffPanel({ thread, added }: { thread: number; added: number }) {
  const [file, lines, removed] = [
    ["src/search/index.ts", SEARCH.slice(0, SEARCH.length - ADDED + added), 3],
    ["src/orders/refund.ts", REFUND, 2],
    ["src/checkout/summary.tsx", SHIPPING, 0],
  ][thread] as [string, readonly Line[], number];
  return (
    <div className="live-diff">
      <div className="live-tabs" aria-hidden="true">
        <b><ICON.diff size={16} aria-hidden="true" />Diff</b>
        <ICON.plus size={16} aria-hidden="true" />
      </div>
      <div className="live-file">
        <ICON.down size={15} aria-hidden="true" />
        <b>{file}</b>
        <Count added={lines.filter(([kind]) => kind === "add").length} removed={removed} />
      </div>
      <pre>
        {lines.map(([kind, number, code]) => (
          <span key={`${kind}${number}`} className={thread === 0 && kind === "add" && number > 15 ? "live-line live-in" : "live-line"} data-kind={kind}>
            <i>{number}</i>
            <code>{colour(code)}</code>
          </span>
        ))}
      </pre>
    </div>
  );
}

export function HeroWorkspaceDemo({ windowScale }: { windowScale: MotionValue<number> }) {
  const live = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const rows = useRef<(HTMLButtonElement | null)[]>([]);
  const demo = demoAt(usePlayback(live));
  const [thread, setThread] = useState(0);
  // Phones show the list or one conversation, never both.
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<Answer>("none");
  const [merged, setMerged] = useState(false);

  useEffect(() => {
    if (answer !== "running") return;
    const timer = window.setTimeout(() => setAnswer("passed"), 1500);
    return () => window.clearTimeout(timer);
  }, [answer]);

  const codex: Status = answer === "none" ? demo.codex : answer === "running" ? "working" : "done";
  const statuses: readonly Status[] = [demo.claude, codex, demo.opencode];
  const waiting = statuses.filter((status) => status === "approval").length;
  const { project, title, agent } = THREADS[thread];

  function show(index: number) {
    setThread(index);
    setOpen(true);
    // Hidden on wide screens, where the focus stays on the row.
    requestAnimationFrame(() => back.current?.focus({ preventScroll: true }));
  }
  function close() {
    setOpen(false);
    requestAnimationFrame(() => rows.current[thread]?.focus({ preventScroll: true }));
  }

  return (
    <figure id="interface" className="workspace">
      <figcaption className="sr-only">
        A small working copy of the KingsCode window, with three agents busy at once. Choose a conversation to open it.
      </figcaption>
      <motion.div className="workspace-preview" style={{ "--workspace-scale": windowScale } as MotionStyle}>
        <div className="window">
          <div className="live" ref={live} data-open={open}>
            <div className="live-side">
              <div className="live-brand">
                <ICON.panel size={18} aria-hidden="true" />
                <KingsCodeCrown width={19} aria-hidden="true" />
                <b>KingsCode</b>
              </div>
              <div className="live-find" aria-hidden="true">
                <ICON.search size={17} aria-hidden="true" />
                <span>Search</span>
                <ICON.folder size={17} aria-hidden="true" />
                <ICON.compose size={17} aria-hidden="true" />
              </div>
              <div className="live-needs" data-waiting={waiting > 0}>
                Needs you{waiting > 0 && <b>{waiting}</b>}
              </div>
              <div className="live-threads">
                {THREADS.map((item, i) => (
                  <button
                    key={item.title}
                    ref={(element) => { rows.current[i] = element; }}
                    type="button"
                    data-reaction={item.reaction}
                    aria-pressed={thread === i}
                    aria-label={`${item.title}, ${item.agent}, ${STATUS[statuses[i]]}`}
                    onClick={() => show(i)}
                  >
                    <span>
                      <Tag thread={i} />
                      {item.project}
                      <span className="live-status" data-status={statuses[i]}>
                        {statuses[i] === "working" ? <Spinner /> : statuses[i] === "done" ? <ICON.check size={14} aria-hidden="true" /> : <ICON.shield size={14} aria-hidden="true" />}
                        {STATUS[statuses[i]]}
                      </span>
                    </span>
                    <strong>{item.title}</strong>
                    <span><Logo thread={i} />{item.agent}<time>{item.time}</time></span>
                  </button>
                ))}
              </div>
              <div className="live-foot" aria-hidden="true">
                <div>Settled<span>12</span><CaretRightIcon size={14} aria-hidden="true" /></div>
                <div>
                  <ICON.gear size={18} aria-hidden="true" /><ICON.pull size={18} aria-hidden="true" />
                  <ICON.issue size={18} aria-hidden="true" /><ICON.chart size={18} aria-hidden="true" />
                </div>
              </div>
            </div>
            <div className="live-main">
              <div className="live-head">
                <button ref={back} type="button" className="live-back" aria-label="Back to the conversations" onClick={close}>
                  <ICON.back size={20} aria-hidden="true" />
                </button>
                <Tag thread={thread} />
                <span>{project}</span>
                <span aria-hidden="true">/</span>
                <b>{title}</b>
              </div>
              <div className="live-talk" key={thread}>
                {thread === 0 && <SearchThread demo={demo} />}
                {thread === 1 && <RefundThread demo={demo} answer={answer} onAnswer={setAnswer} />}
                {thread === 2 && <ShippingThread demo={demo} merged={merged} onMerge={setMerged} />}
              </div>
              <div className="live-composer" aria-hidden="true">
                Ask anything. @ files, $ skills, / commands
                <div>
                  <PaperclipIcon size={18} aria-hidden="true" />
                  <span><Logo thread={thread} />{agent}</span>
                  <i><ICON.up size={16} aria-hidden="true" /></i>
                </div>
              </div>
            </div>
            <DiffPanel thread={thread} added={demo.added} />
          </div>
        </div>
      </motion.div>
      <p className="sr-only" role="status">
        {answer === "passed" ? "Codex ran the test. 6 passed." : answer === "declined" ? "Declined. The command didn’t run." : merged ? "Merged into main." : ""}
      </p>
    </figure>
  );
}
