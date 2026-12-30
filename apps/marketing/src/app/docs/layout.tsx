import type { ReactNode } from "react";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { RootProvider } from "fumadocs-ui/provider/next";
import { DocsLogo } from "@/components/docs/DocsLogo";
import { DocsSearch } from "@/components/docs/DocsSearch";
import { docsSource } from "@/lib/docs";
import { GITHUB_REPO_URL } from "@/lib/kingscode-data";
import "./docs.css";

export default function Layout({ children }: { readonly children: ReactNode }) {
  return (
    <RootProvider
      // The same saved choice as the rest of the site, which starts light.
      theme={{
        storageKey: "kingscode-marketing-theme",
        defaultTheme: "light",
        enableSystem: false,
        hotKey: false,
      }}
      search={{ SearchDialog: DocsSearch }}
    >
      <DocsLayout
        tree={docsSource.getPageTree()}
        githubUrl={GITHUB_REPO_URL}
        nav={{ title: <DocsLogo />, url: "/" }}
        links={[
          { text: "Download", url: "/#download" },
          { text: "KingsCode Cloud", url: "/cloud" },
        ]}
        themeSwitch={{ mode: "light-dark" }}
      >
        {children}
      </DocsLayout>
    </RootProvider>
  );
}
