import type { Metadata } from "next";
import { Footer } from "@/components/Footer";
import { Navbar } from "@/components/Navbar";
import { StarsProvider } from "@/components/StarsProvider";
import { CloudClose } from "@/components/cloud/CloudClose";
import { CloudHero } from "@/components/cloud/CloudHero";
import { CloudHosting } from "@/components/cloud/CloudHosting";
import { CloudMotion } from "@/components/cloud/CloudMotion";
import { CloudPricing } from "@/components/cloud/CloudPricing";
import { CloudQuestions } from "@/components/cloud/CloudQuestions";
import { CloudSteps } from "@/components/cloud/CloudSteps";
import { CloudWallet } from "@/components/cloud/CloudWallet";
import { fetchLiveGitHubStars } from "@/lib/stars";
import "./cloud.css";

const title = "KingsCode Cloud: say “deploy” and it’s online";
const description =
  "Put what you build in KingsCode online. Ask any agent to deploy, approve the price, and share the link. Simple websites are free to host.";

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: "/cloud" },
  openGraph: { title, description, type: "website", url: "/cloud", siteName: "KingsCode" },
};

export default async function CloudPage() {
  const stars = await fetchLiveGitHubStars();
  return (
    <StarsProvider initialStars={stars?.stars ?? null}>
      <div className="cloud">
        <Navbar page="cloud" />
        <main id="main-content" tabIndex={-1}>
          <CloudHero />
          <CloudSteps />
          <CloudHosting />
          <CloudPricing />
          <CloudWallet />
          <CloudQuestions />
          <CloudClose />
        </main>
        <CloudMotion />
        <Footer page="cloud" />
      </div>
    </StarsProvider>
  );
}
