"use client";

import { ArrowDownToLine, ArrowUpRight, Code2 } from "./LineIcons";
import { useEffect, useState } from "react";
import {
  GITHUB_REPO_URL,
  PLATFORM_DOWNLOADS,
  RELEASES_ALL_URL,
  type PlatformId,
} from "@/lib/kingscode-data";
import {
  compareReleaseVersions,
  parseReleaseVersion,
} from "@/lib/releases";
import { KingsCodeCrown } from "./KingsCodeMark";
import { CopyCommand } from "./CopyCommand";
import { useReleases } from "./ReleaseProvider";

/*
 * Download, kept quiet: one button for the detected platform, one line of
 * real release facts, and the other platforms as a sentence of links. The
 * landscape below is the picture. #download keeps its landscape and bottom
 * padding: the companion bot lands there (see BotCompanion).
 */

// Fixed to UTC so the server and browser print the same date.
const published = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

export function DownloadHub() {
  const releases = useReleases();
  const [platformId, setPlatformId] = useState<PlatformId>("macos-arm64");
  const [track, setTrack] = useState<"beta" | "stable" | null>(null);

  useEffect(() => {
    if (navigator.userAgent.includes("Windows")) setPlatformId("windows-x64");
    else if (/Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent))
      setPlatformId("linux-x64");
  }, []);

  const platform =
    PLATFORM_DOWNLOADS.find((item) => item.id === platformId) ?? PLATFORM_DOWNLOADS[0];
  // Follow live catalog updates until the visitor chooses a release track.
  // Only offer the Beta channel when it is actually newer than the default
  // release; a stale beta tag would otherwise downgrade the download.
  const beta =
    releases.beta &&
    compareReleaseVersions(
      parseReleaseVersion(releases.beta.version)!,
      parseReleaseVersion(releases.latest.version)!,
    ) > 0
      ? releases.beta
      : null;
  const channels = { stable: releases.stable, beta };
  const release = track ? (channels[track] ?? releases.latest) : releases.latest;

  const source = platform.id === "source";
  const filename = platform.filenameTemplate.replace("{version}", release.version);
  const installer = release.assets[filename];
  const date = release.publishedAt ? published.format(new Date(release.publishedAt)) : null;
  const others = PLATFORM_DOWNLOADS.filter((item) => item !== platform);
  const shortName = (label: string) => label.replace(" (x64)", "");

  return (
    <section id="download" className="block-section">
      <div className="wrap download-panel">
        <KingsCodeCrown tone="brand" className="download-crown" aria-hidden="true" />
        <h2>Download KingsCode.</h2>
        <p className="download-lede">Free and open source, for macOS, Windows and Linux.</p>

        <div className="download-main" key={platform.id + release.version}>
          {source ? (
            <a className="button primary download-cta" href={GITHUB_REPO_URL}>
              <Code2 size={18} /> Build from source
            </a>
          ) : (
            <a className="button primary download-cta" href={installer ?? release.htmlUrl}>
              <ArrowDownToLine size={18} />
              {installer ? `Download for ${shortName(platform.label)}` : "Find the installer on GitHub"}
            </a>
          )}

          <p className="download-meta">
            {source ? (
              <span>{platform.requirement}</span>
            ) : (
              <>
                <span>v{release.version}</span>
                <span className="tracks" role="group" aria-label="Release channel">
                  {(["stable", "beta"] as const).map((channel) => (
                    <button key={channel} type="button" disabled={!channels[channel]}
                      aria-pressed={release.version === channels[channel]?.version}
                      onClick={() => setTrack(channel)}>
                      {channel === "stable" ? "Stable" : "Beta"}
                    </button>
                  ))}
                </span>
                {date && <span>{date}</span>}
                <span>{platform.requirement}</span>
                <a href={release.assets["SHA256SUMS.txt"] ?? release.htmlUrl}>
                  SHA256SUMS <ArrowUpRight size={12} />
                </a>
              </>
            )}
          </p>
          {!source && installer && <p className="download-file">{filename}</p>}
          {source && <CopyCommand command={filename} />}
        </div>

        <p className="platforms" role="group" aria-label="Choose your platform">
          Also for{" "}
          {others.map((item, i) => (
            <span key={item.id}>
              <button type="button" onClick={() => setPlatformId(item.id)}>
                {item.id === "source" ? "building from source" : shortName(item.label)}
              </button>
              {i < others.length - 2 ? ", " : i === others.length - 2 ? " or " : "."}
            </span>
          ))}
        </p>

        <div className="download-note" key={platform.id}>
          <p>
            <b>{platform.postInstallTitle}.</b> {platform.postInstallNote}
            {platform.extraFormats && <> {platform.extraFormats}.</>}
          </p>
          {platform.postInstallCommand && !source && <CopyCommand command={platform.postInstallCommand} />}
          <p id="how-it-works" className="download-first">
            <b>First launch.</b> Open a repository, sign in under Settings → Providers, then start a
            thread with your preferred agent. <a href={RELEASES_ALL_URL}>All releases <ArrowUpRight size={12} /></a>
          </p>
        </div>
      </div>
    </section>
  );
}
