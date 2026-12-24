/**
 * Public stats at stats.kingscode.dev. Once a day it saves one file of aggregates covering every
 * complete UTC day, and `GET /stats.json` serves that file, so a visit never queries anything.
 *
 * Every other path comes from the `apps/stats` site on KingsCode Cloud, which reserves the
 * subdomains of kingscode.dev, so the name is attached here in our own Cloudflare zone.
 */

import { readStats } from "./aggregates.mjs";
import { fetchGitHubSummary } from "./github.mjs";

const SITE_ORIGIN = "https://weur-04qgxfh-m1.kingscode.site";
const SNAPSHOT = "daily";
const PAGE_MAX_AGE_SECONDS = 60;

async function serveSnapshot(env) {
  const snapshot = await env.SNAPSHOTS.get(SNAPSHOT);
  if (snapshot === null) {
    return Response.json({ error: "Stats are not ready yet" }, { status: 503 });
  }
  return new Response(snapshot, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=600",
    },
  });
}

async function saveSnapshot(env) {
  const now = new Date();
  const [previous, github, stats] = await Promise.all([
    env.SNAPSHOTS.get(SNAPSHOT, "json"),
    fetchGitHubSummary().catch((error) => {
      console.error(error);
      return null;
    }),
    readStats(env.DB, now.toISOString().slice(0, 10)),
  ]);
  const snapshot = {
    generatedAt: now.toISOString(),
    // Yesterday's stars and downloads beat none when GitHub refuses today.
    github: github ?? previous?.github ?? null,
    ...stats,
  };
  await env.SNAPSHOTS.put(SNAPSHOT, JSON.stringify(snapshot));
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const { pathname } = new URL(request.url);
    if (pathname === "/stats.json") {
      return serveSnapshot(env);
    }
    // Assigning the path keeps the host fixed, whatever the path looks like.
    const siteUrl = new URL(SITE_ORIGIN);
    siteUrl.pathname = pathname;
    const page = await fetch(siteUrl, {
      method: request.method,
      cf: { cacheTtl: PAGE_MAX_AGE_SECONDS, cacheEverything: true },
    });
    // KingsCode Cloud marks scripts and styles as unchanging for a year. Ours keep their names
    // between deployments, so that would leave visitors with an old script on a new page.
    const response = new Response(page.body, page);
    response.headers.set("cache-control", `public, max-age=${PAGE_MAX_AGE_SECONDS}`);
    return response;
  },

  async scheduled(_controller, env) {
    await saveSnapshot(env);
  },
};
