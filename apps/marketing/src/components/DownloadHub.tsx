"use client";

import { ArrowDownToLine, ArrowUpRight, Code2 } from "./LineIcons";
import { useEffect, useState } from "react";
import {
  GITHUB_REPO_URL,
  PLATFORM_DOWNLOADS,
  RELEASES_ALL_URL,
  type PlatformId,
  type PlatformDownloadSpec,
} from "@/lib/kingscode-data";
import {
  compareReleaseVersions,
  parseReleaseVersion,
  type ReleaseSummary,
} from "@/lib/releases";
import { KingsCodeCrown } from "./KingsCodeMark";
import { CopyCommand } from "./CopyCommand";
import { useReleases } from "./ReleaseProvider";
import { SendToDesktop } from "./SendToDesktop";

// Fixed to UTC so the server and browser print the same date.
const published = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

export function DownloadHub() {
  const releases = useReleases();
  const [platformId, setPlatformId] = useState<PlatformId | null>(null);
  const [track, setTrack] = useState<"beta" | "stable" | null>(null);

  useEffect(() => {
    const ua = navigator.userAgent;
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua) ||
        (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return;
    if (/Windows/.test(ua)) setPlatformId("windows-x64");
    else if (/Linux/.test(ua)) setPlatformId("linux-x64");
    else if (/Macintosh/.test(ua)) setPlatformId("macos-arm64");
  }, []);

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

  const versions = [releases.latest];
  for (const candidate of [channels.stable, channels.beta]) {
    if (candidate && !versions.some((item) => item.version === candidate.version)) versions.push(candidate);
  }
  const shortName = (label: string) => label.replace(" (x64)", "");

  return (
    <section id="download" className="block-section">
      <div className="wrap download-panel">
        <KingsCodeCrown tone="brand" className="download-crown" aria-hidden="true" />
        <h2>Download KingsCode.</h2>
        <p className="download-lede">Free and open source, for macOS, Windows and Linux.</p>

        <div className="platforms" role="group" aria-label="Choose your platform">
          {PLATFORM_DOWNLOADS.map(({ id, label }) => (
            <button key={id} type="button" aria-pressed={platformId === id} onClick={() => setPlatformId(id)}>
              {id === "source" ? "Build from source" : shortName(label)}
            </button>
          ))}
        </div>
        <div className="tracks" role="group" aria-label="Release channel" inert={!platformId || platformId === "source"}>
          {(["stable", "beta"] as const).map((channel) => (
            <button key={channel} type="button" disabled={!channels[channel]}
              aria-pressed={release.version === channels[channel]?.version} onClick={() => setTrack(channel)}>
              {channel === "stable" ? "Stable" : "Beta"}
            </button>
          ))}
        </div>
        <div className="download-options" aria-live="polite">
          <div className="download-option download-prompt" inert={platformId !== null}>
            <p>KingsCode runs on desktop. Choose a platform to see its installer and setup instructions.</p>
            <SendToDesktop />
          </div>
          {PLATFORM_DOWNLOADS.map((platform) =>
            (platform.id === "source" ? [releases.latest] : versions).map((version) => (
              <DownloadOption key={platform.id + version.version} platform={platform} release={version}
                active={platform.id === platformId && (platform.id === "source" || version.version === release.version)} />
            )),
          )}
        </div>
        <p id="how-it-works" className="download-first">
          <b>First launch.</b> Open a repository, sign in under Settings → Providers, then start a
          thread with your preferred agent. <a href={RELEASES_ALL_URL}>All releases <ArrowUpRight size={12} /></a>
        </p>
      </div>
    </section>
  );
}

function DownloadOption({ platform, release, active }: {
  platform: PlatformDownloadSpec;
  release: ReleaseSummary;
  active: boolean;
}) {
  const source = platform.id === "source";
  const filename = platform.filenameTemplate.replace("{version}", release.version);
  const installer = release.assets[filename];
  const date = release.publishedAt ? published.format(new Date(release.publishedAt)) : null;
  const shortName = (label: string) => label.replace(" (x64)", "");
  return (
    <div className="download-option" inert={!active}>
      <div className="download-main">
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

      <div className="download-note">
        <p>
          <b>{platform.postInstallTitle}.</b> {platform.postInstallNote}
          {platform.extraFormats && <> {platform.extraFormats}.</>}
        </p>
        {platform.postInstallCommand && <CopyCommand command={platform.postInstallCommand} />}
      </div>
    </div>
  );
}
