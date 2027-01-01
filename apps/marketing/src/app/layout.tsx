import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { preload } from "react-dom";
import { botAsset } from "@/lib/bot-assets";
import {
  GITHUB_ORG_URL,
  HOME_DESCRIPTION,
  HOME_TITLE,
  ORG_NAME,
  SITE_NAME,
  SITE_URL,
} from "@/lib/seo";
import { ThemeProvider } from "@/components/ThemeProvider";
import "./globals.css";
import "./hero.css";
import "./bots.css";
import "./features.css";
import "./sections.css";
import "./isles.css";
import "./harbour.css";
import "./motion.css";

const geist = Geist({
  subsets: ["latin"],
  variable: "--font-geist",
  display: "swap",
});

const mono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-code",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  applicationName: SITE_NAME,
  authors: [{ name: ORG_NAME, url: GITHUB_ORG_URL }],
  creator: ORG_NAME,
  publisher: ORG_NAME,
  category: "Developer Tools",
  title: HOME_TITLE,
  description: HOME_DESCRIPTION,
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/favicon.ico" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  openGraph: {
    title: HOME_TITLE,
    description: HOME_DESCRIPTION,
    type: "website",
    locale: "en_US",
    url: SITE_URL,
    siteName: SITE_NAME,
  },
  twitter: {
    card: "summary_large_image",
    title: HOME_TITLE,
    description: HOME_DESCRIPTION,
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#c7eaff" },
    { media: "(prefers-color-scheme: dark)", color: "#040d32" },
  ],
};

// Prevents flash of wrong theme on reload when user previously toggled Dark mode.
const THEME_BOOT_SCRIPT = `
(function(){
  try {
    var saved = localStorage.getItem('kingscode-marketing-theme');
    if (saved === 'dark') {
      document.documentElement.classList.add('dark');
      document.documentElement.style.colorScheme = 'dark';
    } else {
      document.documentElement.classList.remove('dark');
      document.documentElement.style.colorScheme = 'light';
    }
  } catch (e) {}
})();
`;

const BOT_RUNTIME_PRELOAD = `
if (matchMedia("(min-width: 64rem) and (prefers-reduced-motion: no-preference)").matches) {
  var rivePreload = document.createElement("link");
  rivePreload.rel = "preload";
  rivePreload.as = "fetch";
  rivePreload.type = "application/wasm";
  rivePreload.crossOrigin = "anonymous";
  rivePreload.href = navigator.gpu ? "${botAsset("rive-webgpu.wasm")}" : "${botAsset("rive.wasm")}";
  document.head.append(rivePreload);
  if (location.pathname === "/" && !location.hash) {
    var peek = new Image();
    peek.fetchPriority = "high";
    peek.src = "/kingsbot-peek.webp";
    peek.decode().then(function () {
      if (scrollY < 100 && !document.querySelector('.bot-companion canvas[data-ready="true"]')) {
        document.documentElement.setAttribute("data-bot-peek", "");
      }
    }).catch(function () {});
  }
}
`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Desktop motion gets the artboard while the rest of the page hydrates.
  preload(botAsset("kingscode-bot.riv.gz"), {
    as: "fetch",
    crossOrigin: "anonymous",
    media: "(min-width: 64rem) and (prefers-reduced-motion: no-preference)",
  });
  return (
    <html lang="en" suppressHydrationWarning className={`${geist.variable} ${mono.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: BOT_RUNTIME_PRELOAD }} />
      </head>
      <body className="min-h-screen bg-[var(--page-bg)] font-sans text-[var(--text-primary)] antialiased selection:bg-[var(--accent)]/20 selection:text-[var(--text-primary)]">
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}
