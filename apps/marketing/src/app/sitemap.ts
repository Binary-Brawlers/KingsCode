import type { MetadataRoute } from "next";
import { docsSource } from "@/lib/docs";
import { OG_IMAGE_URL, SITE_URL } from "@/lib/seo";

export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
  const lastModified = new Date();
  return [
    {
      url: SITE_URL,
      lastModified,
      changeFrequency: "weekly",
      priority: 1,
      images: [OG_IMAGE_URL],
    },
    {
      url: `${SITE_URL}/cloud`,
      lastModified,
      changeFrequency: "weekly",
      priority: 0.8,
      images: [OG_IMAGE_URL],
    },
    ...docsSource.getPages().map(({ url }) => ({
      url: `${SITE_URL}${url}`,
      lastModified,
      changeFrequency: "weekly" as const,
      priority: 0.6,
    })),
  ];
}
