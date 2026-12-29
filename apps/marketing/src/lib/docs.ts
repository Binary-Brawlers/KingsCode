import { llms, loader, type InferPageType } from "fumadocs-core/source";
import { lucideIconsPlugin } from "fumadocs-core/source/plugins/lucide-icons";
import { defineDocs } from "fumadocs-mdx/macro";
import { GITHUB_REPO_URL } from "./kingscode-data";

const docs = defineDocs({ dir: "content/docs" });

export const docsSource = loader({
  baseUrl: "/docs",
  source: docs.toFumadocsSource(),
  plugins: [lucideIconsPlugin()],
});

export type DocsPageData = InferPageType<typeof docsSource>;

export const SITE_ORIGIN = "https://kingscode.dev";

/** Each page is also exported as Markdown, for the copy button and for agents. */
export const markdownSlug = (page: DocsPageData) =>
  page.slugs.length === 0 ? ["index.md"] : [...page.slugs.slice(0, -1), `${page.slugs.at(-1)}.md`];
export const markdownUrl = (page: DocsPageData) => `/docs-md/${markdownSlug(page).join("/")}`;

export const editUrl = (page: DocsPageData) =>
  `${GITHUB_REPO_URL}/blob/main/apps/marketing/content/docs/${page.path}`;

export async function pageMarkdown(page: DocsPageData) {
  const body = await page.data.getText("processed");
  return `# ${page.data.title}\n\n${page.data.description ?? ""}\n\nURL: ${SITE_ORIGIN}${page.url}\n\n${body.trim()}\n`;
}

export const docsIndex = llms(docsSource, {
  renderUrl: (item) => (item.url.startsWith("/") ? `${SITE_ORIGIN}${item.url}` : item.url),
});
