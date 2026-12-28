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
import { CLOUD_QUESTIONS } from "@/lib/cloud";
import {
  CLOUD_DESCRIPTION,
  CLOUD_TITLE,
  INDEX_ROBOTS,
  OG_IMAGE_ALT,
  OG_IMAGE_PATH,
  SITE_NAME,
  buildCloudJsonLd,
  serializeJsonLd,
} from "@/lib/seo";
import { fetchLiveGitHubStars } from "@/lib/stars";
import "./cloud.css";

export const metadata: Metadata = {
  title: CLOUD_TITLE,
  description: CLOUD_DESCRIPTION,
  alternates: { canonical: "/cloud" },
  robots: INDEX_ROBOTS,
  openGraph: {
    title: CLOUD_TITLE,
    description: CLOUD_DESCRIPTION,
    type: "website",
    locale: "en_US",
    url: "/cloud",
    siteName: SITE_NAME,
    images: [{ url: OG_IMAGE_PATH, width: 1200, height: 630, alt: OG_IMAGE_ALT }],
  },
  twitter: {
    card: "summary_large_image",
    title: CLOUD_TITLE,
    description: CLOUD_DESCRIPTION,
    images: [{ url: OG_IMAGE_PATH, alt: OG_IMAGE_ALT }],
  },
};

export default async function CloudPage() {
  const stars = await fetchLiveGitHubStars();
  const jsonLd = buildCloudJsonLd(CLOUD_QUESTIONS);
  return (
    <StarsProvider initialStars={stars?.stars ?? null}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
      />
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
