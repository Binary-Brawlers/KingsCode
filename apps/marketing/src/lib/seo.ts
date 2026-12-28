export const SITE_URL = "https://kingscode.dev";
export const SITE_NAME = "KingsCode";
export const ORG_NAME = "Binary Brawlers";
export const GITHUB_ORG_URL = "https://github.com/Binary-Brawlers";
export const STATS_URL = "https://stats.kingscode.dev";

export const HOME_TITLE = "KingsCode: run every coding agent in one workspace";
export const HOME_DESCRIPTION =
  "Run Claude Code, Codex, Antigravity, OpenCode and other AI coding agents in one desktop app. Review diffs, approve commands and merge PRs. Free and open source.";

export const CLOUD_TITLE = "KingsCode Cloud: put your project online";
export const CLOUD_DESCRIPTION =
  "Ask any agent in KingsCode to deploy your project, approve the price and share the link. Static websites are free to host, with pay-as-you-go servers.";

export const OG_IMAGE_PATH = "/opengraph-image.png";
export const OG_IMAGE_URL = `${SITE_URL}${OG_IMAGE_PATH}`;
export const OG_IMAGE_ALT = "KingsCode: run every coding agent in one native workspace";

export const INDEX_ROBOTS = {
  index: true,
  follow: true,
  googleBot: {
    index: true,
    follow: true,
    "max-image-preview": "large" as const,
    "max-snippet": -1,
    "max-video-preview": -1,
  },
};

export interface FaqItem {
  readonly question: string;
  readonly answer: string;
}

/**
 * Serializes JSON-LD safely for embedding inside a `<script type="application/ld+json">`
 * tag by escaping `<` to `\u003c` so `</script>` sequences can never break out.
 */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

export interface HomeJsonLdOptions {
  readonly softwareVersion: string;
  readonly githubRepoUrl: string;
  readonly supportedAgents: readonly string[];
}

/**
 * Structured data graph for the homepage (`https://kingscode.dev`).
 * Links the website, publisher organization, GitHub repository, and desktop app
 * entity so search engines can disambiguate KingsCode clearly.
 */
export function buildHomeJsonLd({
  softwareVersion,
  githubRepoUrl,
  supportedAgents,
}: HomeJsonLdOptions) {
  const agentList = supportedAgents.join(", ");

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${SITE_URL}/#organization`,
        name: ORG_NAME,
        url: SITE_URL,
        logo: {
          "@type": "ImageObject",
          url: `${SITE_URL}/kingscode-icon.png`,
        },
        sameAs: [GITHUB_ORG_URL, githubRepoUrl],
      },
      {
        "@type": "WebSite",
        "@id": `${SITE_URL}/#website`,
        name: SITE_NAME,
        alternateName: ["KingsCode Desktop", "KingsCode App"],
        url: SITE_URL,
        description: HOME_DESCRIPTION,
        inLanguage: "en-US",
        publisher: { "@id": `${SITE_URL}/#organization` },
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${SITE_URL}/#app`,
        name: SITE_NAME,
        applicationCategory: "DeveloperApplication",
        operatingSystem: "macOS, Windows, Linux",
        softwareVersion,
        url: SITE_URL,
        downloadUrl: `${SITE_URL}/#download`,
        installUrl: `${SITE_URL}/#download`,
        image: `${SITE_URL}/kingscode-icon.png`,
        screenshot: OG_IMAGE_URL,
        description: HOME_DESCRIPTION,
        isAccessibleForFree: true,
        license: `${githubRepoUrl}/blob/main/LICENSE`,
        sameAs: [githubRepoUrl],
        author: { "@id": `${SITE_URL}/#organization` },
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
        featureList: [
          `Run ${agentList}, and custom Agent Client Protocol (ACP) coding agents side by side`,
          "Review live diffs, approve or decline tool calls, and undo any turn",
          "Isolated Git worktrees, pull request review, and embedded terminal + browser preview",
          "Local Rust daemon and Tauri desktop app with remote control from phone or SSH",
          "One-click deployments with KingsCode Cloud",
        ],
      },
    ],
  };
}

/**
 * Structured data graph for the KingsCode Cloud page (`https://kingscode.dev/cloud`).
 */
export function buildCloudJsonLd(questions: readonly FaqItem[]) {
  const cloudPageUrl = `${SITE_URL}/cloud`;
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        "@id": `${cloudPageUrl}#webpage`,
        url: cloudPageUrl,
        name: CLOUD_TITLE,
        description: CLOUD_DESCRIPTION,
        inLanguage: "en-US",
        isPartOf: { "@id": `${SITE_URL}/#website` },
        breadcrumb: { "@id": `${cloudPageUrl}#breadcrumb` },
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${cloudPageUrl}#breadcrumb`,
        itemListElement: [
          {
            "@type": "ListItem",
            position: 1,
            name: SITE_NAME,
            item: SITE_URL,
          },
          {
            "@type": "ListItem",
            position: 2,
            name: "KingsCode Cloud",
            item: cloudPageUrl,
          },
        ],
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${cloudPageUrl}#service`,
        name: "KingsCode Cloud",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web",
        url: cloudPageUrl,
        image: OG_IMAGE_URL,
        description: CLOUD_DESCRIPTION,
        author: { "@id": `${SITE_URL}/#organization` },
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
          description: "Static websites are free to host; servers and databases are pay as you go.",
        },
      },
      {
        "@type": "FAQPage",
        "@id": `${cloudPageUrl}#faq`,
        mainEntity: questions.map(({ question, answer }) => ({
          "@type": "Question",
          name: question,
          acceptedAnswer: {
            "@type": "Answer",
            text: answer,
          },
        })),
      },
    ],
  };
}
