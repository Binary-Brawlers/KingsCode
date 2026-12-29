import { preload } from "react-dom";
import { BotShowcase } from "@/components/BotShowcase";
import { AgentHandoffSection } from "@/components/AgentHandoffSection";
import { ArchitectureSection } from "@/components/ArchitectureSection";
import { RemoteSection } from "@/components/RemoteSection";
import { WorkflowSection } from "@/components/WorkflowSection";
import { DownloadHub } from "@/components/DownloadHub";
import { Footer } from "@/components/Footer";
import { HeroSection } from "@/components/HeroSection";
import { Navbar } from "@/components/Navbar";
import { ReleaseProvider } from "@/components/ReleaseProvider";
import { ScrollMotion } from "@/components/ScrollMotion";
import { StarsProvider } from "@/components/StarsProvider";
import { botAsset } from "@/lib/bot-assets";
import { FALLBACK_RELEASE_CATALOG, fetchLiveReleaseCatalogFromGitHub } from "@/lib/releases";
import { fetchLiveGitHubStars } from "@/lib/stars";

const BOT_RUNTIME_PRELOAD = `
if (matchMedia("(min-width: 64rem) and (prefers-reduced-motion: no-preference)").matches) {
  var rivePreload = document.createElement("link");
  rivePreload.rel = "preload";
  rivePreload.as = "fetch";
  rivePreload.type = "application/wasm";
  rivePreload.crossOrigin = "anonymous";
  rivePreload.href = navigator.gpu ? "${botAsset("rive-webgpu.wasm")}" : "${botAsset("rive.wasm")}";
  document.head.append(rivePreload);
}
`;

export default async function HomePage() {
  // Desktop motion gets the artboard while the rest of the page hydrates.
  preload(botAsset("kingscode-bot.riv.gz"), {
    as: "fetch",
    crossOrigin: "anonymous",
    media: "(min-width: 64rem) and (prefers-reduced-motion: no-preference)",
  });
  const [liveReleases, liveStars] = await Promise.all([
    fetchLiveReleaseCatalogFromGitHub(),
    fetchLiveGitHubStars(),
  ]);
  const initialReleases = liveReleases ?? FALLBACK_RELEASE_CATALOG;

  return (
    <ReleaseProvider initialReleases={initialReleases}>
      <StarsProvider initialStars={liveStars?.stars ?? null}>
        <script dangerouslySetInnerHTML={{ __html: BOT_RUNTIME_PRELOAD }} />
        <ScrollMotion />
        <Navbar />

        <main id="main-content" tabIndex={-1}>
          <HeroSection />
          <BotShowcase />
          <WorkflowSection />
          <AgentHandoffSection />
          <ArchitectureSection />
          <RemoteSection />
          <DownloadHub />
        </main>

        <Footer />
      </StarsProvider>
    </ReleaseProvider>
  );
}
