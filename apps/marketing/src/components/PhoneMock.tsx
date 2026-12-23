import Image from "next/image";
import {
  ArrowUp,
  Check,
  Cable,
  LayoutPanelLeft,
  Laptop,
  Monitor,
  Database,
  ShieldCheck,
  Terminal,
} from "./LineIcons";
import { CLIP, Glyph } from "./WorkflowSection";

/*
 * The phone on the train's table: a metal frame around glass, and the app as
 * it looks at that width. Everything is sized in ems of the phone's height, so
 * it scales as one piece. RemoteSection's painter slides the screens.
 */

const DOTS = "M5 12h.01M12 12h.01M19 12h.01";

function Header({ title }: { title: string }) {
  return (
    <div className="phone-header">
      <LayoutPanelLeft size={18} />
      <p>
        <span>fieldnotes</span>
        <i>/</i>
        <b>{title}</b>
      </p>
      <Glyph d={DOTS} size={18} />
    </div>
  );
}

function Composer() {
  return (
    <div className="phone-composer">
      <p>Ask anything...</p>
      <div>
        <Glyph d={CLIP} size={17} />
        <span>
          <Image src="/claude.svg" alt="" width={14} height={14} /> Claude Code
        </span>
        <i>
          <ArrowUp size={16} />
        </i>
      </div>
    </div>
  );
}

const machines = [
  { name: "Studio PC", state: "Connected over Wi-Fi", on: true, Icon: Monitor },
  { name: "Build server", state: "Connected over Tailscale", on: true, Icon: Database },
  { name: "Laptop", state: "Offline", on: false, Icon: Laptop },
];

export function PhoneMock() {
  return (
    <div className="ride-phone" aria-hidden="true">
      <i className="phone-key action" />
      <i className="phone-key up" />
      <i className="phone-key down" />
      <i className="phone-key power" />
      <div className="phone-frame">
        <div className="phone-bezel">
          <div className="phone-glass">
            <div className="phone-page camera">
              <i className="phone-code" />
              <i className="phone-finder" />
              <p className="phone-found">
                <Check size={17} /> Studio PC
              </p>
              <div className="phone-shutter">
                <i />
              </div>
            </div>
            <div className="phone-page">
              <Header title="Speed up search" />
              <div className="phone-thread">
                <p className="phone-you">
                  Search lags in large notebooks. Find out why and fix it.
                </p>
                <p className="phone-worked">Worked for 41s</p>
                <p className="phone-tool">
                  <Terminal size={15} /> pnpm bench search
                </p>
                <p>
                  Every keystroke rescans the whole notebook. I’m moving search onto an index that
                  updates as notes change.
                </p>
                <p className="phone-tool">
                  <Terminal size={15} /> pnpm test search
                </p>
                <p>All 31 search tests pass.</p>
              </div>
              <Composer />
            </div>
            <div className="phone-page">
              <Header title="Speed up search" />
              <div className="phone-thread">
                <p>
                  A keystroke now takes 12 ms. I’d like to rebuild the index for the notes you
                  already have.
                </p>
                <div className="phone-approval">
                  <p className="phone-tool">
                    <Terminal size={15} /> pnpm search:rebuild
                  </p>
                  <p className="phone-state">
                    <span className="wait">
                      <ShieldCheck size={15} /> Waiting for approval
                    </span>
                    <span className="done">
                      <Check size={15} /> Approved
                    </span>
                  </p>
                  <div>
                    <b className="no">Decline</b>
                    <b className="yes">Approve</b>
                  </div>
                </div>
                <p className="phone-after">
                  Rebuilding now. 5,000 notes to go, I’ll tell you when it’s done.
                </p>
              </div>
              <Composer />
            </div>
            <div className="phone-page">
              <div className="phone-header">
                <LayoutPanelLeft size={18} />
                <p>
                  <b>Connections</b>
                </p>
              </div>
              <div className="phone-machines">
                {machines.map(({ name, state, on, Icon }) => (
                  <div key={name} data-on={on}>
                    <Icon size={20} />
                    <p>
                      <b>{name}</b>
                      <span>{state}</span>
                    </p>
                    <i />
                  </div>
                ))}
                <p className="phone-add">
                  <Cable size={17} /> Add environment
                </p>
              </div>
            </div>

            <div className="phone-status">
              <b>9:41</b>
              <svg viewBox="0 0 68 14" fill="currentColor">
                <path d="M0 9h3v4H0zM5 6.5h3V13H5zM10 3.5h3V13h-3zM15 1h3v12h-3z" />
                <path d="M31 2.2c2.9 0 5.500 1.100 7.400 3l-1.500 1.600A8.400 8.400 0 0 0 31 4.400a8.400 8.400 0 0 0-5.900 2.400l-1.500-1.600a10.500 10.500 0 0 1 7.400-3Zm0 4.300c1.700 0 3.200.700 4.300 1.800l-1.500 1.600a4 4 0 0 0-5.600 0l-1.500-1.600A6 6 0 0 1 31 6.500Zm0 4.200 1.700 1.200L31 13.600l-1.700-1.700Z" />
                <path
                  d="M46 2.500h16a2.500 2.500 0 0 1 2.500 2.500v4.500A2.500 2.500 0 0 1 62 12H46a2.500 2.500 0 0 1-2.500-2.500V5A2.500 2.500 0 0 1 46 2.500Zm0 1A1.500 1.500 0 0 0 44.500 5v4.500A1.500 1.500 0 0 0 46 11h16a1.500 1.500 0 0 0 1.500-1.500V5A1.500 1.500 0 0 0 62 3.500ZM46.200 4.500h12.300a.7.7 0 0 1 .7.7v4.100a.7.7 0 0 1-.7.7H46.200a.7.7 0 0 1-.7-.7V5.200a.7.7 0 0 1 .7-.7ZM65.500 5.700c.9.300 1.500.900 1.500 1.550s-.6 1.250-1.500 1.550Z"
                  fillRule="evenodd"
                />
              </svg>
            </div>
            <i className="phone-island" />
            <i className="phone-home" />
            <i className="phone-glare" />
          </div>
        </div>
      </div>
    </div>
  );
}
