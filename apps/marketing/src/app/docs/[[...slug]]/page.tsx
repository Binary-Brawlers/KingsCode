import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Accordion, Accordions } from "fumadocs-ui/components/accordion";
import { Step, Steps } from "fumadocs-ui/components/steps";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
  EditOnGitHub,
  MarkdownCopyButton,
  ViewOptionsPopover,
} from "fumadocs-ui/layouts/docs/page";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { docsSource, editUrl, markdownUrl, SITE_ORIGIN } from "@/lib/docs";

interface Props {
  readonly params: Promise<{ slug?: string[] }>;
}

const components = { ...defaultMdxComponents, Accordion, Accordions, Step, Steps, Tab, Tabs };

export default async function Page({ params }: Props) {
  const page = docsSource.getPage((await params).slug);
  if (!page) notFound();
  const { body: Content, toc } = await page.data.load();

  return (
    <DocsPage toc={toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <div className="docs-actions">
        <MarkdownCopyButton markdownUrl={markdownUrl(page)} />
        <ViewOptionsPopover
          markdownUrl={markdownUrl(page)}
          githubUrl={editUrl(page)}
          pageUrl={`${SITE_ORIGIN}${page.url}`}
        />
      </div>
      <DocsBody>
        <Content components={components} />
      </DocsBody>
      <EditOnGitHub href={editUrl(page)} />
    </DocsPage>
  );
}

export const dynamicParams = false;

export function generateStaticParams() {
  return docsSource.generateParams();
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = docsSource.getPage((await params).slug);
  if (!page) notFound();
  const title = page.url === "/docs" ? "KingsCode documentation" : `${page.data.title} | KingsCode docs`;
  const { description } = page.data;
  return {
    title,
    description,
    alternates: { canonical: page.url },
    openGraph: { title, description, type: "article", url: page.url, siteName: "KingsCode" },
  };
}
