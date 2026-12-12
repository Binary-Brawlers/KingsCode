import { ArrowUp, ArrowUpRight } from "lucide-react";
import { ACP_SPEC_URL, GITHUB_REPO_URL, RELEASES_ALL_URL } from "@/lib/kingscode-data";
import { KingsCodeCrown } from "./KingsCodeMark";

export function Footer() {
  return (
    <footer>
      <div className="wrap">
        <div>
          <a className="wordmark" href="#">
            <KingsCodeCrown tone="brand" aria-hidden="true" /> KingsCode
          </a>
          <p className="mt-3 text-sm">Open source · MIT License · Early alpha</p>
        </div>
        <nav aria-label="Product">
          <strong>Product</strong>
          <a href="#interface">Workspace</a>
          <a href="#bots">Bots</a>
          <a href="#workflows">Feature demos</a>
          <a href="#download">Download</a>
        </nav>
        <nav aria-label="Resources">
          <strong>Resources</strong>
          {[
            ["GitHub", GITHUB_REPO_URL],
            ["Releases", RELEASES_ALL_URL],
            ["Contributing", `${GITHUB_REPO_URL}/blob/main/CONTRIBUTING.md`],
            ["Security", `${GITHUB_REPO_URL}/blob/main/SECURITY.md`],
            ["ACP spec", ACP_SPEC_URL],
          ].map(([label, href]) => (
            <a href={href} key={label}>
              {label}
              <ArrowUpRight size={14} />
            </a>
          ))}
        </nav>
        <a href="#" className="icon-button" aria-label="Back to top">
          <ArrowUp size={19} />
        </a>
      </div>
    </footer>
  );
}
