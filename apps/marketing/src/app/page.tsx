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
import { FALLBACK_RELEASE_CATALOG, fetchLiveReleaseCatalogFromGitHub } from "@/lib/releases";
import { fetchLiveGitHubStars } from "@/lib/stars";

export default async function HomePage() {
  const [liveReleases, liveStars] = await Promise.all([
    fetchLiveReleaseCatalogFromGitHub(),
    fetchLiveGitHubStars(),
  ]);
  const initialReleases = liveReleases ?? FALLBACK_RELEASE_CATALOG;

  return (
    <ReleaseProvider initialReleases={initialReleases}>
      <StarsProvider initialStars={liveStars?.stars ?? null}>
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
