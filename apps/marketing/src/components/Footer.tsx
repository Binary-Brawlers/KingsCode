"use client";

import { ArrowUpRight } from "./LineIcons";
import { useEffect, useState } from "react";
import { ACP_SPEC_URL, GITHUB_REPO_URL, RELEASES_ALL_URL } from "@/lib/kingscode-data";
import { EveningScene } from "./EveningScene";

const project = [
  ["GitHub", GITHUB_REPO_URL],
  ["Releases", RELEASES_ALL_URL],
  ["Contributing", `${GITHUB_REPO_URL}/blob/main/CONTRIBUTING.md`],
] as const;
const trust = [
  ["Security", `${GITHUB_REPO_URL}/blob/main/SECURITY.md`],
  ["MIT License", `${GITHUB_REPO_URL}/blob/main/LICENSE`],
  ["ACP spec", ACP_SPEC_URL],
] as const;

/**
 * The ground under the night kingdom. On the homepage the evening has already
 * fallen over the download section; elsewhere it falls here.
 */
export function Footer({ page = "home" }: { page?: "home" | "cloud" }) {
  const home = page === "home" ? "" : "/";
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return (
    <>
      {(page !== "home" || reduced) && (
        <EveningScene home={home} still={reduced ? "night" : undefined} />
      )}
      <footer className="site-footer">
        <div className="site-footer-in">
          <div className="site-footer-free">
            <p>Early alpha for macOS, Windows and Linux.</p>
            <a className="button primary" href={`${home}#download`}>
              Download
            </a>
          </div>
          <nav aria-label="Product">
            <strong>Product</strong>
            <a href="/">Desktop</a>
            <a href="/cloud">Cloud</a>
            <a href={`${home}#download`}>Download</a>
          </nav>
          <nav aria-label="The tour" className="site-footer-tour">
            <strong>The tour</strong>
            <a href={`${home}#bots`}>Bots</a>
            <a href={`${home}#workflows`}>One task</a>
            <a href={`${home}#agents`}>Your agents</a>
            <a href={`${home}#architecture`}>Your computer</a>
          </nav>
          {[
            ["Project", project],
            ["Trust", trust],
          ].map(([title, links]) => (
            <nav key={title as string} aria-label={title as string}>
              <strong>{title as string}</strong>
              {(links as typeof project).map(([label, href]) => (
                <a href={href} key={label}>
                  {label}
                  <ArrowUpRight size={14} aria-hidden="true" />
                </a>
              ))}
            </nav>
          ))}
        </div>
      </footer>
    </>
  );
}
