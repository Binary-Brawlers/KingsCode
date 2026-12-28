import type { Metadata } from "next";
import { BotShowcase } from "@/components/BotShowcase";
import { AgentHandoffSection } from "@/components/AgentHandoffSection";
import { ArchitectureSection } from "@/components/ArchitectureSection";
import { RemoteSection } from "@/components/RemoteSection";
import { CompareSection } from "@/components/CompareSection";
import { HarbourSection } from "@/components/HarbourSection";
import { WorkflowSection } from "@/components/WorkflowSection";
import { DownloadHub } from "@/components/DownloadHub";
import { Footer } from "@/components/Footer";
import { HeroSection } from "@/components/HeroSection";
import { Navbar } from "@/components/Navbar";
import { ReleaseProvider } from "@/components/ReleaseProvider";
import { ScrollMotion } from "@/components/ScrollMotion";
import { StarsProvider } from "@/components/StarsProvider";
import { AGENT_PROVIDERS, GITHUB_REPO_URL } from "@/lib/kingscode-data";
import { FALLBACK_RELEASE_CATALOG, fetchLiveReleaseCatalogFromGitHub } from "@/lib/releases";
import { INDEX_ROBOTS, buildHomeJsonLd, serializeJsonLd } from "@/lib/seo";
import { fetchLiveGitHubStars } from "@/lib/stars";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  robots: INDEX_ROBOTS,
};

export default async function HomePage() {
  const [liveReleases, liveStars] = await Promise.all([
    fetchLiveReleaseCatalogFromGitHub(),
    fetchLiveGitHubStars(),
  ]);
  const initialReleases = liveReleases ?? FALLBACK_RELEASE_CATALOG;
  const jsonLd = buildHomeJsonLd({
    softwareVersion: initialReleases.latest.version,
    githubRepoUrl: GITHUB_REPO_URL,
    supportedAgents: AGENT_PROVIDERS.filter((agent) => agent.id !== "custom-acp").map(
      (agent) => agent.name,
    ),
  });

  return (
    <ReleaseProvider initialReleases={initialReleases}>
      <StarsProvider initialStars={liveStars?.stars ?? null}>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
        />
        <ScrollMotion />
        <Navbar />

        <main id="main-content" tabIndex={-1}>
          <HeroSection />
          <BotShowcase />
          <WorkflowSection />
          <AgentHandoffSection />
          <CompareSection />
          <ArchitectureSection />
          <HarbourSection />
          <RemoteSection />
          <DownloadHub />
        </main>

        <Footer />
      </StarsProvider>
    </ReleaseProvider>
  );
}
