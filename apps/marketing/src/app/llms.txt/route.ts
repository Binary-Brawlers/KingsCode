import { docsIndex } from "@/lib/docs";

export const dynamic = "force-static";

export async function GET() {
  return new Response(await docsIndex.index());
}
