import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { preload } from "react-dom";
import { botAsset } from "@/lib/bot-assets";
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
  metadataBase: new URL("https://kingscode.dev"),
  alternates: { canonical: "/" },
  title: "KingsCode: run every coding agent in one workspace",
  description:
    "Use Claude Code, Codex, Antigravity, OpenCode and others at the same time in one desktop app. Review changes, approve commands and merge pull requests. Free and open source.",
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/favicon.ico" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  openGraph: {
    title: "KingsCode: run every coding agent in one workspace",
    description:
      "Use Claude Code, Codex, Antigravity, OpenCode and others at the same time in one desktop app. Review changes, approve commands and merge pull requests. Free and open source.",
    type: "website",
    url: "https://kingscode.dev",
    siteName: "KingsCode",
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
