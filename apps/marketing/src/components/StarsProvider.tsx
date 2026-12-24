"use client";

/**
 * Client GitHub star state seeded from build-time GitHub metadata and refreshed
 * live from the KingsCode Cloud API, re-polling on an interval so the count
 * keeps itself current. Local development falls back to GitHub directly.
 */

import { Star } from "./LineIcons";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { CLOUD_URL } from "@/lib/cloud";
import {
  formatStarCount,
  GITHUB_REPO_API_URL,
  isValidStarsSummary,
  resolveGitHubStarsFromRepoApi,
  type GitHubStarsSummary,
} from "@/lib/stars";

/** Re-poll cadence: the badge ticks up within a few minutes of a new star. */
const STARS_REFRESH_MS = 60_000;

interface StarsState {
  readonly stars: number | null;
}

const StarsContext = createContext<StarsState>({ stars: null });

async function fetchClientLiveStars(signal: AbortSignal): Promise<GitHubStarsSummary | null> {
  try {
    const liveResponse = await fetch(`${CLOUD_URL}/v1/site/stars`, { signal });
    if (liveResponse.ok) {
      const payload: unknown = await liveResponse.json();
      if (isValidStarsSummary(payload)) {
        return payload;
      }
    }
  } catch {
    if (signal.aborted) return null;
  }

  // Fallback for local `next dev`, such as offline from KingsCode Cloud. Never in production:
  // every visitor polling GitHub directly would only run into its rate limit.
  if (process.env.NODE_ENV !== "development") return null;
  try {
    const githubResponse = await fetch(GITHUB_REPO_API_URL, {
      headers: { Accept: "application/vnd.github+json" },
      signal,
    });
    if (!githubResponse.ok) return null;
    const payload: unknown = await githubResponse.json();
    return resolveGitHubStarsFromRepoApi(payload);
  } catch {
    return null;
  }
}

export function StarsProvider({
  initialStars,
  children,
}: {
  initialStars: number | null;
  children: ReactNode;
}) {
  const [stars, setStars] = useState<number | null>(initialStars);

  useEffect(() => {
    const controller = new AbortController();

    async function refresh() {
      const live = await fetchClientLiveStars(controller.signal);
      if (!controller.signal.aborted && live) {
        setStars((prev) => (prev === live.stars ? prev : live.stars));
      }
    }

    // Poll only while the tab is visible; catch up as soon as it is shown again.
    let interval: ReturnType<typeof setInterval> | null = null;
    function startPolling() {
      if (interval !== null) return;
      void refresh();
      interval = setInterval(() => void refresh(), STARS_REFRESH_MS);
    }
    function stopPolling() {
      if (interval === null) return;
      clearInterval(interval);
      interval = null;
    }
    function onVisibilityChange() {
      if (document.visibilityState === "visible") startPolling();
      else stopPolling();
    }

    onVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      controller.abort();
      stopPolling();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return <StarsContext.Provider value={{ stars }}>{children}</StarsContext.Provider>;
}

export function useGitHubStars(): StarsState {
  return useContext(StarsContext);
}

/** A small count reads as a warning, so the badge waits until it helps. */
const MIN_STARS_SHOWN = 100;

/**
 * Compact "★ 1.2k" badge for GitHub CTAs. Renders nothing until a live count
 * is available, so buttons never show an empty placeholder.
 */
export function StarsBadge({
  className = "",
  starClassName = "",
}: {
  readonly className?: string;
  readonly starClassName?: string;
}) {
  const { stars } = useGitHubStars();
  if (stars === null || stars < MIN_STARS_SHOWN) return null;
  return (
    <span className={`inline-flex items-center gap-1 tabular-nums ${className}`}>
      <Star
        aria-hidden="true"
        className={`h-3 w-3 ${starClassName}`}
        animated={false}
      />
      <span>{formatStarCount(stars)}</span>
    </span>
  );
}
