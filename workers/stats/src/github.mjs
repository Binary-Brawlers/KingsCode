/** Stars, forks and installer downloads from GitHub's public API. */

const GITHUB_API_URL = "https://api.github.com/repos/Binary-Brawlers/KingsCode";
const INSTALLER_SYSTEMS = {
  dmg: "macos",
  exe: "windows",
  appimage: "linux",
  deb: "linux",
  rpm: "linux",
};

async function fetchGitHubJson(url) {
  const response = await fetch(url, {
    headers: { accept: "application/vnd.github+json", "user-agent": "stats-dashboard" },
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  return response.json();
}

async function fetchAllReleases() {
  const releases = [];
  for (let page = 1; ; page += 1) {
    const batch = await fetchGitHubJson(`${GITHUB_API_URL}/releases?per_page=100&page=${page}`);
    releases.push(...batch);
    if (batch.length < 100) return releases;
  }
}

function countInstallerDownloads(assets) {
  const downloads = { macos: 0, windows: 0, linux: 0 };
  for (const { name, download_count: count } of assets) {
    const system = INSTALLER_SYSTEMS[name.split(".").pop().toLowerCase()];
    if (system) downloads[system] += count;
  }
  return downloads;
}

/** Throws when GitHub refuses, which it does past 60 requests an hour from one address. */
export async function fetchGitHubSummary() {
  const [repository, releases] = await Promise.all([
    fetchGitHubJson(GITHUB_API_URL),
    fetchAllReleases(),
  ]);
  return {
    stars: repository.stargazers_count,
    forks: repository.forks_count,
    // Releases without an installer only carry the updater's feed.
    releases: releases
      .map(({ tag_name: tag, published_at: publishedAt, assets }) => ({
        tag,
        publishedAt,
        ...countInstallerDownloads(assets),
      }))
      .filter(({ macos, windows, linux }) => macos + windows + linux > 0),
  };
}
