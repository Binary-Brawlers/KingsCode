import { docsSource, markdownSlug, pageMarkdown } from "@/lib/docs";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return docsSource.getPages().map((page) => ({ slug: markdownSlug(page) }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string[] }> }) {
  const path = (await params).slug.join("/");
  const page = docsSource.getPages().find((candidate) => markdownSlug(candidate).join("/") === path);
  if (!page) return new Response("Not found", { status: 404 });
  return new Response(await pageMarkdown(page), {
    headers: { "content-type": "text/markdown; charset=utf-8" },
  });
}
