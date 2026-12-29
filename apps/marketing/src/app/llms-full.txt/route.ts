import { docsSource, pageMarkdown } from "@/lib/docs";

export const dynamic = "force-static";

export async function GET() {
  const pages = await Promise.all(docsSource.getPages().map(pageMarkdown));
  return new Response(pages.join("\n---\n\n"));
}
