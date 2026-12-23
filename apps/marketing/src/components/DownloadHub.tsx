"use client";

import { ArrowDownToLine, ArrowUpRight, Code2 } from "./LineIcons";
import { useEffect, useRef, useState } from "react";
import {
  GITHUB_REPO_URL,
  PLATFORM_DOWNLOADS,
  RELEASES_ALL_URL,
  type PlatformId,
  type PlatformDownloadSpec,
} from "@/lib/kingscode-data";
import { compareReleaseVersions, parseReleaseVersion, type ReleaseSummary } from "@/lib/releases";
import { CopyCommand } from "./CopyCommand";
import { EveningScene, type Cargo } from "./EveningScene";
import { useReleases } from "./ReleaseProvider";
import { SendToDesktop } from "./SendToDesktop";

// Fixed to UTC so the server and browser print the same date.
const published = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** What the button and the sentence below it call each download. */
const systems: readonly { name: string; platform: PlatformId }[] = [
  { name: "Windows", platform: "windows-x64" },
  { name: "Mac", platform: "macos-arm64" },
  { name: "Intel Mac", platform: "macos-x64" },
  { name: "Linux", platform: "linux-x64" },
];
const systemOf = (id: PlatformId | null): Cargo =>
  !id
    ? "crown"
    : id === "source"
      ? "source"
      : id.startsWith("macos")
        ? "mac"
        : id.startsWith("windows")
          ? "windows"
          : "linux";

/** What to do once the file has arrived. Shown after the download starts, when it helps. */
const nextSteps: Record<"windows" | "mac" | "linux", readonly { title: string; note?: string }[]> =
  {
    windows: [
      { title: "Open the file." },
      {
        title: "If Windows warns you, click More info, then Run anyway.",
        note: "Our builds aren’t signed yet.",
      },
      { title: "Open a project and sign in to your agent." },
    ],
    mac: [
      { title: "Open the file and move KingsCode to Applications." },
      {
        title: "Right-click the app and choose Open.",
        note: "Your Mac will warn you, because our builds aren’t signed yet.",
      },
      { title: "Open a project and sign in to your agent." },
    ],
    linux: [
      { title: "Allow the file to run, and open it:" },
      { title: "Open a project and sign in to your agent." },
    ],
  };
const requirements: Record<PlatformId, string> = {
  "windows-x64": "Windows 10 and 11",
  "macos-arm64": "macOS 13.3 or later",
  "macos-x64": "macOS 13.3 or later",
  "linux-x64": "AppImage, .deb or .rpm",
  source: "Rust and TypeScript",
};

export function DownloadHub() {
  const releases = useReleases();
  const [platformId, setPlatformId] = useState<PlatformId | null>(null);
  const [track, setTrack] = useState<"beta" | "stable" | null>(null);

  useEffect(() => {
    const ua = navigator.userAgent;
    if (
      /Android|iPhone|iPad|iPod|Mobile/i.test(ua) ||
      (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
    )
      return;
    if (/Windows/.test(ua)) setPlatformId("windows-x64");
    else if (/Linux/.test(ua)) setPlatformId("linux-x64");
    else if (/Macintosh/.test(ua)) setPlatformId("macos-arm64");
  }, []);

  // Follow live catalog updates until the visitor chooses a release track.
  // Only offer the Beta channel when it is actually newer than the stable
  // release; a stale beta tag would otherwise downgrade the download.
  const beta =
    releases.beta &&
    compareReleaseVersions(
      parseReleaseVersion(releases.beta.version)!,
      parseReleaseVersion((releases.stable ?? releases.latest).version)!,
    ) > 0
      ? releases.beta
      : null;
  const channels = { stable: releases.stable, beta };
  const release = track ? (channels[track] ?? releases.latest) : releases.latest;

  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const main = useRef<HTMLAnchorElement>(null);
  const after = useRef<HTMLHeadingElement>(null);
  const [asked, setAsked] = useState(0);
  // Once the download has started, the words change to what comes next.
  const [started, setStarted] = useState(false);
  function choose(id: PlatformId) {
    setPlatformId(id);
    setStarted(false);
    setAsked((count) => count + 1);
  }
  // The choice just made leaves the sentence, so move on to its download.
  useEffect(() => {
    if (asked) main.current?.focus({ preventScroll: true });
  }, [asked]);
  useEffect(() => {
    if (started) after.current?.focus({ preventScroll: true });
  }, [started]);

  const platform = PLATFORM_DOWNLOADS.find(({ id }) => id === platformId);
  const system = systemOf(platformId);
  const source = platformId === "source";
  const filename = platform?.filenameTemplate.replace("{version}", release.version) ?? "";
  const installer = release.assets[filename];
  const date = release.publishedAt ? published.format(new Date(release.publishedAt)) : null;
  // Intel is offered only to someone who is already looking at a Mac.
  const others = systems.filter(
    ({ platform: id }) => id !== platformId && (id !== "macos-x64" || system === "mac"),
  );
  const name = systems.find(({ platform: id }) => id === platformId)?.name;

  return (
    <section id="download" className="block-section download">
      <EveningScene home="" cargo={system} still={reduced ? "day" : undefined}>
        <div className="download-copy">
          {started && (system === "windows" || system === "mac" || system === "linux") ? (
            <div className="download-after" key="after">
              <h2 ref={after} tabIndex={-1}>
                It’s on <span>its way.</span>
              </h2>
              <ol className="download-steps">
                {nextSteps[system].map(({ title, note }, i) => (
                  <li key={title}>
                    <div>
                      <p>
                        <b>{title}</b>
                        {note && <> {note}</>}
                      </p>
                      {system === "linux" && i === 0 && (
                        <CopyCommand command={platform!.postInstallCommand!} />
                      )}
                    </div>
                  </li>
                ))}
              </ol>
              <p className="download-else">
                Didn’t start? <a href={installer}>Try again</a>, or{" "}
                <button type="button" onClick={() => choose(platformId!)}>
                  go back
                </button>
                .
              </p>
            </div>
          ) : (
            <div key="before">
              <h2>
                Download <span>KingsCode.</span>
              </h2>
              <p className="download-lede">Free and open source.</p>
              {platform ? (
                <a
                  ref={main}
                  className="button primary download-cta"
                  href={source ? GITHUB_REPO_URL : (installer ?? release.htmlUrl)}
                  onClick={() => {
                    // Let the browser take the link first.
                    if (installer && !source) window.setTimeout(() => setStarted(true), 350);
                  }}
                >
                  {source ? <Code2 size={22} /> : <ArrowDownToLine size={22} />}
                  {source
                    ? "Get the code"
                    : installer
                      ? `Download for ${name}`
                      : "Find it on GitHub"}
                </a>
              ) : (
                <SendToDesktop />
              )}
              {source && <CopyCommand command={platform!.postInstallCommand!} />}
              <div className="download-else">
                <p role="group" aria-label="Other computers">
                  {platform ? "Also for " : "For "}
                  {others.map(({ name, platform: next }, i) => (
                    <span key={next}>
                      <button type="button" onClick={() => choose(next)}>
                        {name}
                      </button>
                      {i < others.length - 2 ? ", " : i === others.length - 2 ? " and " : ""}
                    </span>
                  ))}
                  .
                </p>
                <details className="download-details" key={platformId}>
                  <summary>More options</summary>
                  <div>
                    <p>
                      Version {release.version}
                      {date && <>, {date}</>}.
                      {platform && !source && <> For {requirements[platform.id]}.</>}
                    </p>
                    {channels.stable && channels.beta && (
                      <span className="download-chips" role="group" aria-label="Release channel">
                        {(["stable", "beta"] as const).map((channel) => (
                          <button
                            key={channel}
                            type="button"
                            aria-pressed={release.version === channels[channel]?.version}
                            onClick={() => setTrack(channel)}
                          >
                            {channel === "stable" ? "Stable" : "Beta"}
                          </button>
                        ))}
                      </span>
                    )}
                    <ul>
                      {!source && (
                        <li>
                          <button type="button" onClick={() => choose("source")}>
                            Build it yourself
                          </button>
                        </li>
                      )}
                      <li>
                        <a href={RELEASES_ALL_URL}>
                          Older versions <ArrowUpRight size={13} />
                        </a>
                      </li>
                      <li>
                        <a href={release.assets["SHA256SUMS.txt"] ?? release.htmlUrl}>
                          Checksums <ArrowUpRight size={13} />
                        </a>
                      </li>
                    </ul>
                    {system === "mac" && (
                      <>
                        <p>If your Mac won’t open the app, run this in Terminal:</p>
                        <CopyCommand command={platform!.postInstallCommand!} />
                      </>
                    )}
                  </div>
                </details>
              </div>
            </div>
          )}
        </div>
      </EveningScene>
    </section>
  );
}
