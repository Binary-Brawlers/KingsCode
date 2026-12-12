import { ArrowUpRight, ChevronDown } from "lucide-react";
import { ARCHITECTURE_CRATES, GITHUB_REPO_URL } from "@/lib/kingscode-data";
import { GitHubMark } from "./KingsCodeMark";

export function ArchitectureSection() {
  return (
    <section id="architecture" className="block-section wrap split">
      <div className="intro">
        <span className="eyebrow">Architecture</span>
        <h2>
          Native by design.
          <br />
          Open by default.
        </h2>
        <p>
          A Tauri desktop window, a Rust process to run your tools, and a local SQLite database for
          your threads. Explore the code behind each part.
        </p>
        <a className="text-link" href={GITHUB_REPO_URL}>
          <GitHubMark /> View on GitHub <ArrowUpRight size={16} />
        </a>
      </div>
      <div className="crates">
        {ARCHITECTURE_CRATES.map((crate) => (
          <details key={crate.id} name="crates" open={crate.id === "desktop"}>
            <summary>
              {crate.title}
              <code>{crate.path}</code>
              <ChevronDown size={18} />
            </summary>
            <div>
              <p>{crate.detail}</p>
              <a href={`${GITHUB_REPO_URL}/tree/main/${crate.path}`} className="text-link">
                Explore {crate.path} <ArrowUpRight size={15} />
              </a>
            </div>
          </details>
        ))}
      </div>
    </section>
  );
}
