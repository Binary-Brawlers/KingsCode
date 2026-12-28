import assert from "node:assert/strict";
import test from "node:test";
import { CLOUD_QUESTIONS } from "./cloud.ts";
import { AGENT_PROVIDERS, GITHUB_REPO_URL } from "./kingscode-data.ts";
import {
  OG_IMAGE_URL,
  SITE_NAME,
  SITE_URL,
  buildCloudJsonLd,
  buildHomeJsonLd,
  serializeJsonLd,
} from "./seo.ts";

test("serializeJsonLd escapes closing script tags safely", () => {
  const serialized = serializeJsonLd({ text: "</script><script>alert(1)</script>" });
  assert.equal(serialized.includes("</script>"), false);
  assert.equal(serialized.includes("\\u003c/script>"), true);
  assert.deepEqual(JSON.parse(serialized), { text: "</script><script>alert(1)</script>" });
});

test("buildHomeJsonLd links Organization, WebSite, and SoftwareApplication entities", () => {
  const graph = buildHomeJsonLd({
    softwareVersion: "0.4.5",
    githubRepoUrl: GITHUB_REPO_URL,
    supportedAgents: AGENT_PROVIDERS.filter((agent) => agent.id !== "custom-acp").map(
      (agent) => agent.name,
    ),
  })["@graph"];
  const org = graph.find((node) => node["@type"] === "Organization");
  const website = graph.find((node) => node["@type"] === "WebSite");
  const app = graph.find((node) => node["@type"] === "SoftwareApplication");

  assert.ok(org && website && app);
  assert.equal(website.name, SITE_NAME);
  assert.equal(website.url, SITE_URL);
  assert.deepEqual(website.publisher, { "@id": org["@id"] });
  assert.equal(app.softwareVersion, "0.4.5");
  assert.equal(app.screenshot, OG_IMAGE_URL);
  assert.equal(app.offers.price, "0");
  assert.ok(app.sameAs.includes(GITHUB_REPO_URL));
  assert.ok(org.sameAs.includes(GITHUB_REPO_URL));
});

test("buildCloudJsonLd emits BreadcrumbList and FAQPage matching CLOUD_QUESTIONS", () => {
  const graph = buildCloudJsonLd(CLOUD_QUESTIONS)["@graph"];
  const breadcrumb = graph.find((node) => node["@type"] === "BreadcrumbList");
  const faq = graph.find((node) => node["@type"] === "FAQPage");

  assert.ok(breadcrumb && faq);
  assert.equal(breadcrumb.itemListElement.length, 2);
  assert.equal(breadcrumb.itemListElement[0].item, SITE_URL);
  assert.equal(breadcrumb.itemListElement[1].item, `${SITE_URL}/cloud`);
  assert.equal(faq.mainEntity.length, CLOUD_QUESTIONS.length);
  assert.equal(faq.mainEntity[0].name, CLOUD_QUESTIONS[0].question);
  assert.equal(faq.mainEntity[0].acceptedAnswer.text, CLOUD_QUESTIONS[0].answer);
});
