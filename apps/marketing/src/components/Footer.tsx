"use client";

import { ArrowUpRight } from "./LineIcons";
import { useEffect, useState } from "react";
import { GITHUB_REPO_URL, RELEASES_ALL_URL } from "@/lib/kingscode-data";
import { STATS_URL } from "@/lib/seo";
import { EveningScene } from "./EveningScene";

const project = [
  ["GitHub", GITHUB_REPO_URL],
  ["Releases", RELEASES_ALL_URL],
  ["Contributing", `${GITHUB_REPO_URL}/blob/main/CONTRIBUTING.md`],
  ["Security", `${GITHUB_REPO_URL}/blob/main/SECURITY.md`],
  ["MIT License", `${GITHUB_REPO_URL}/blob/main/LICENSE`],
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
      {(page !== "home" || reduced) && <EveningScene home={home} still={reduced ? "night" : undefined} />}
      <footer className="site-footer">
        <div className="site-footer-in">
          <div className="site-footer-free">
            <a className="button primary" href={`${home}#download`}>Download KingsCode</a>
          </div>
          <nav aria-label="Product">
            <strong>Product</strong>
            <a href="/">Desktop</a>
            <a href="/cloud">Cloud</a>
            <a href="/docs">Docs</a>
            <a href={STATS_URL}>Stats<ArrowUpRight size={14} aria-hidden="true" /></a>
          </nav>
          <nav aria-label="Features" className="site-footer-tour">
            <strong>Features</strong>
            <a href={`${home}#bots`}>Bots</a>
            <a href={`${home}#workflows`}>Tasks</a>
            <a href={`${home}#agents`}>Agents</a>
            <a href={`${home}#compare`}>Compare models</a>
            <a href={`${home}#architecture`}>Your computer</a>
            <a href={`${home}#computer-use`}>Computer use</a>
            <a href={`${home}#anywhere`}>Your phone</a>
          </nav>
          <nav aria-label="Project">
            <strong>Project</strong>
            {project.map(([label, href]) => (
              <a href={href} key={label}>{label}<ArrowUpRight size={14} aria-hidden="true" /></a>
            ))}
          </nav>
        </div>
      </footer>
    </>
  );
}
