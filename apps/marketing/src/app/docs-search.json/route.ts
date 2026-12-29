import { createFromSource } from "fumadocs-core/search/server";
import { docsSource } from "@/lib/docs";

export const dynamic = "force-static";

/** The search index. The browser downloads it the first time someone searches. */
export const { staticGET: GET } = createFromSource(docsSource);
