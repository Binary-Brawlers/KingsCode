"use client";

import {
  ArrowDownToLine,
  ArrowUpRight,
  Info,
  Code2,
  Laptop,
  Monitor,
  Terminal,
} from "./LineIcons";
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

const platformIcons = {
  "macos-arm64": Laptop,
  "macos-x64": Laptop,
  "windows-x64": Monitor,
  "linux-x64": Terminal,
  source: Code2,
};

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
  const versions = [releases.latest];
  for (const candidate of [releases.stable, beta]) {
    if (candidate && candidate.version !== releases.latest.version) versions.push(candidate);
  }

  return (
    <section id="download" className="block-section">
      <div className="wrap">
        <div className="intro">
          <KingsCodeCrown tone="brand" className="mx-auto w-16" aria-hidden="true" />
          <h2>Download KingsCode</h2>
          <p>Free and open source. Pick your platform or build from source.</p>
        </div>
        <div className="download-panel">
          <div className="platforms" role="group" aria-label="Choose your platform">
            {PLATFORM_DOWNLOADS.map((item) => {
              const Icon = platformIcons[item.id];
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={item === platform}
                  onClick={() => setPlatformId(item.id)}
                >
                  <Icon size={18} />
                  {item.label}
                </button>
              );
            })}
          </div>
          <div className="installer">
            <div className="tracks" inert={platform.id === "source"}>
              {(["stable", "beta"] as const).map((channel) => (
                <button
                  key={channel}
                  type="button"
                  disabled={!channels[channel]}
                  aria-pressed={release.version === channels[channel]?.version}
                  onClick={() => setTrack(channel)}
                >
                  {channel === "stable" ? "Stable" : "Beta"}
                </button>
              ))}
              <a href={RELEASES_ALL_URL} className="text-link">
                All releases <ArrowUpRight size={14} />
              </a>
            </div>
            {PLATFORM_DOWNLOADS.map((item) =>
              (item.id === "source" ? [release] : versions).map((version) => (
                <InstallerBody
                  key={item.id + version.version}
                  platform={item}
                  release={version}
                  active={item === platform && version.version === release.version}
                />
              )),
            )}
          </div>
          <p id="how-it-works" className="quick-start">
            <strong>First launch</strong> Open a repository, sign in under{" "}
            <strong>Settings → Providers</strong>, then start a thread with your preferred agent.
          </p>
        </div>
      </div>
    </section>
  );
}

function InstallerBody({ platform, release, active }: {
  platform: PlatformDownloadSpec;
  release: ReleaseSummary;
  active: boolean;
}) {
  const filename = platform.filenameTemplate.replace("{version}", release.version);
  const installer = release.assets[filename];
  const source = platform.id === "source";

  return (
    <div className="installer-body" data-source={source} inert={!active}>
      <h3>{platform.label}</h3>
      <p>{platform.requirement}</p>
      {source ? (
        <>
          <CopyCommand command={filename} />
          <a className="text-link" href={GITHUB_REPO_URL}>
            Open repository <ArrowUpRight size={16} />
          </a>
        </>
      ) : (
        <>
          {installer && <code className="block mt-3 text-xs break-all">{filename}</code>}
          {platform.extraFormats && <p>{platform.extraFormats}</p>}
          <div className="mt-6 flex flex-wrap items-center gap-5">
            <a className="button primary" href={installer ?? release.htmlUrl}>
              <ArrowDownToLine size={17} />
              {installer ? `Download v${release.version}` : "Find installer on GitHub"}
            </a>
            <a
              className="text-link"
              href={release.assets["SHA256SUMS.txt"] ?? release.htmlUrl}
            >
              SHA256SUMS.txt <ArrowUpRight size={14} />
            </a>
          </div>
        </>
      )}
      <div className="post-install">
        <h4>
          <Info size={16} />
          {platform.postInstallTitle}
        </h4>
        <p>{platform.postInstallNote}</p>
        {platform.postInstallCommand && (
          <CopyCommand key={platform.id} command={platform.postInstallCommand} />
        )}
      </div>
    </div>
  );
}
