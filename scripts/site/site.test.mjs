import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { callCloud, deploySite } from "./cloud.mjs";
import {
  DOCS_DIR,
  documentedVersion,
  isAheadOfRelease,
  missingFromDocs,
  pagePath,
  planDraft,
  problemsInDraft,
} from "./lib.mjs";

const changelog = "# What's new\n\n## 1.10.0\n\n- **New:** a thing.\n\n## 1.9.0\n\n- Old.\n";
const home = 'These guides cover **KingsCode 1.10.0**.\n<Card title="What\'s new in 1.10.0" />';

describe("docs versions", () => {
  it("compares versions as numbers", () => {
    assert.equal(documentedVersion(changelog), "1.10.0");
    assert.equal(documentedVersion("no sections"), null);
  });

  it("accepts a version only when What's new and the home page cover it", () => {
    assert.deepEqual(missingFromDocs("1.10.0", { changelog, home }), []);
    assert.equal(missingFromDocs("1.11.0", { changelog, home }).length, 3);
    assert.equal(missingFromDocs("1.1.0", { changelog, home }).length, 3);
    const empty = "## 1.10.0\n\n## 1.9.0\n\n- Old.\n";
    assert.equal(missingFromDocs("1.10.0", { changelog: empty, home }).length, 1);
  });

  it("holds docs for a version that isn't released", () => {
    assert.equal(isAheadOfRelease(changelog, "v1.9.0"), true);
    assert.equal(isAheadOfRelease(changelog, "v1.10.0"), false);
    assert.equal(isAheadOfRelease(changelog, "v1.10.1"), false);
  });
});

describe("planDraft", () => {
  const plan = (noteFiles, requestedVersion) =>
    planDraft({ noteFiles, requestedVersion, changelog });

  it("drafts for the newest notes and starts from what the docs cover", () => {
    assert.deepEqual(plan(["1.9.0.md", "1.11.0.md", "1.12.0.md"]), {
      needed: true,
      version: "1.12.0",
      since: "1.10.0",
    });
  });

  it("drafts nothing for a beta or a covered version", () => {
    assert.equal(plan(["1.10.0.md", "1.11.0-beta.1.md"]).needed, false);
    assert.equal(plan([], "1.10.0").needed, false);
    assert.equal(plan([]).needed, false);
  });

  it("takes a requested version and refuses anything that isn't one", () => {
    assert.deepEqual(plan([], "v1.11.0"), { needed: true, version: "1.11.0", since: "1.10.0" });
    for (const raw of ["1.11.0-beta.1", "latest", "1.11.0\nneeded=true"]) {
      assert.throws(() => plan([], raw), /not a stable version/, raw);
    }
  });
});

describe("problemsInDraft", () => {
  const change = (path, { mode = "100644", status = "M" } = {}) =>
    `:100644 ${mode} aaaaaaa bbbbbbb ${status}\t${path}\n`;

  it("accepts new and edited docs pages", () => {
    const diff =
      change(`${DOCS_DIR}/index.mdx`) +
      change(`${DOCS_DIR}/automate/new.mdx`, { status: "A" }) +
      change(`${DOCS_DIR}/automate/meta.json`);
    assert.deepEqual(problemsInDraft(diff), []);
  });

  it("refuses everything else", () => {
    for (const diff of [
      "",
      change(".github/workflows/ci.yml"),
      change(`${DOCS_DIR}/script.js`),
      change(`${DOCS_DIR}-other/index.mdx`),
      change(`${DOCS_DIR}/index.mdx`, { status: "D" }),
      change(`${DOCS_DIR}/index.mdx`, { mode: "120000" }),
      change(`${DOCS_DIR}/index.mdx`, { mode: "100755" }),
    ]) {
      assert.equal(problemsInDraft(diff).length, 1, diff);
    }
  });
});

it("finds the address of each exported page", () => {
  assert.equal(pagePath("index.html"), "/");
  assert.equal(pagePath("docs/automate/bots.html"), "/docs/automate/bots");
  for (const file of ["404.html", "_not-found.html", "docs/index.md", "robots.txt"]) {
    assert.equal(pagePath(file), null, file);
  }
});

describe("KingsCode Cloud", () => {
  const answer = (result, status = 200) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status });
  const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

  function fakeCloud(statuses) {
    const requests = [];
    const fetch = async (url, { headers, body }) => {
      if (url.startsWith("https://uploads.example/")) {
        requests.push({ upload: url, headers, body });
        return new Response(null, { status: 200 });
      }
      const { params } = JSON.parse(body);
      requests.push({ ...params, headers });
      if (params.name === "create_zip_upload") {
        const slot = { upload_url: "https://uploads.example/secret", zip_url: "https://zip" };
        return answer({ structuredContent: slot });
      }
      if (params.name === "update_app") return answer(text({ deployment_id: "d1" }));
      return answer(text({ deployment: { status: statuses.shift() } }));
    };
    return { fetch, requests };
  }

  it("uploads, deploys and waits, without ever allowing a charge", async () => {
    const cloud = fakeCloud(["DEPLOYING", "DEPLOYED"]);
    const zip = Buffer.from("zip");
    const id = await deploySite({ token: "t", appId: "app", zip, fetch: cloud.fetch });
    assert.equal(id, "d1");
    const calls = cloud.requests.filter(({ name }) => name);
    assert.deepEqual(
      calls.map(({ name }) => name),
      ["create_zip_upload", "update_app", "watch_deployment", "watch_deployment"],
    );
    for (const call of calls) {
      assert.equal(call._meta["kingscode.cloud/maxChargeMicros"], 0);
      assert.equal(call.headers.authorization, "Bearer t");
    }
    assert.deepEqual(calls[1].arguments, {
      app_id: "app",
      payload: { repo_url: "https://zip", is_static: true, publish_directory: "." },
    });
    const upload = cloud.requests.find((request) => request.upload);
    assert.equal(upload.headers.authorization, undefined);
  });

  it("fails when the deployment fails", async () => {
    const { fetch } = fakeCloud(["FAILED"]);
    const deploy = deploySite({ token: "t", appId: "app", zip: Buffer.from(""), fetch });
    await assert.rejects(deploy, /ended as FAILED/);
  });

  it("reports why a call was refused", async () => {
    const refused = { isError: true, content: [{ type: "text", text: "This token needs deploy." }] };
    const fetch = async () => answer(refused);
    await assert.rejects(callCloud("t", "update_app", {}, { fetch }), /This token needs deploy/);
    const denied = async () =>
      new Response(JSON.stringify({ error: { message: "Sign in again." } }), { status: 401 });
    await assert.rejects(callCloud("t", "x", {}, { fetch: denied }), /Sign in again.*401/);
  });
});
