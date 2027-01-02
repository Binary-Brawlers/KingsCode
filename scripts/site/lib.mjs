// Rules for keeping kingscode.dev and its docs in step with releases. The commands that use them
// are in site.mjs; see "Website and docs" in docs/releasing.md.

import { compareVersions, formatVersion, parseVersion } from "../release/lib.mjs";

export const DOCS_DIR = "apps/marketing/content/docs";
export const CHANGELOG_FILE = `${DOCS_DIR}/help/changelog.mdx`;
export const HOME_FILE = `${DOCS_DIR}/index.mdx`;

function parseStable(raw) {
  const version = parseVersion(raw);
  return version?.beta === null ? version : null;
}

/** The newest stable version among `names`, such as tags or note file names, or null. */
export function newestStable(names) {
  const versions = names.map(parseStable).filter((version) => version !== null);
  const newest = versions.sort(compareVersions).at(-1);
  return newest ? formatVersion(newest) : null;
}

/** The newest version that What's new has a section for, or null. */
export function documentedVersion(changelog) {
  const headings = [...changelog.matchAll(/^## (\d+\.\d+\.\d+)[ \t]*$/gm)];
  return newestStable(headings.map(([, version]) => version));
}

/** What the docs still need before `version` can be released; empty when they're ready. */
export function missingFromDocs(version, { changelog, home }) {
  const escaped = version.replaceAll(".", "\\.");
  const missing = [];
  const section = new RegExp(`^## ${escaped}[ \\t]*\\n+- `, "m");
  if (!section.test(changelog)) {
    missing.push(`${CHANGELOG_FILE} needs a "## ${version}" section with a list of changes.`);
  }
  if (!home.includes(`**KingsCode ${version}**`)) {
    missing.push(`${HOME_FILE} must say that the guides cover **KingsCode ${version}**.`);
  }
  if (!home.includes(`What's new in ${version}"`)) {
    missing.push(`${HOME_FILE} must link to "What's new in ${version}".`);
  }
  return missing;
}

/**
 * Which docs to draft. `noteFiles` are the names in release-notes/. Starting from the version the
 * docs cover, rather than from the last release, also picks up releases whose docs were missed.
 */
export function planDraft({ requestedVersion = "", noteFiles, changelog }) {
  const documented = documentedVersion(changelog);
  if (documented === null) throw new Error(`${CHANGELOG_FILE} has no version sections.`);
  const notes = noteFiles.filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3));
  const requested = requestedVersion.trim();
  if (requested && parseStable(requested) === null) {
    throw new Error(`"${requested}" is not a stable version such as 1.2.3.`);
  }
  const version = requested ? formatVersion(parseStable(requested)) : newestStable(notes);
  const isNewer =
    version !== null && compareVersions(parseVersion(version), parseVersion(documented)) > 0;
  return { needed: isNewer, version: version ?? "", since: documented };
}

/** Whether the docs describe a version people can't install yet. */
export function isAheadOfRelease(changelog, latestTag) {
  const documented = documentedVersion(changelog);
  const latest = parseStable(latestTag);
  if (documented === null || latest === null) return false;
  return compareVersions(parseVersion(documented), latest) > 0;
}

/** The address a file of the exported site is served at, or null for files that aren't pages. */
export function pagePath(file) {
  const name = file.replaceAll("\\", "/");
  if (!name.endsWith(".html") || /(^|\/)(_|404)/.test(name)) return null;
  return name === "index.html" ? "/" : `/${name.slice(0, -".html".length)}`;
}

/**
 * Problems with a drafted change, given `git diff --cached --raw` output. A draft may only add or
 * edit ordinary docs pages: it's written by an agent, and a later job with more access applies it.
 */
export function problemsInDraft(rawDiff) {
  const lines = rawDiff.split("\n").filter(Boolean);
  if (lines.length === 0) return ["The draft changes nothing."];
  return lines.flatMap((line) => {
    const [details, ...paths] = line.split("\t");
    const [, mode, , , status] = details.split(" ");
    const path = paths.join("\t");
    const isPage =
      path.startsWith(`${DOCS_DIR}/`) && (path.endsWith(".mdx") || path.endsWith("/meta.json"));
    if (!isPage) return [`${path} is not a docs page.`];
    if (mode !== "100644" || !["A", "M"].includes(status)) {
      return [`${path} may only be added or edited.`];
    }
    return [];
  });
}
