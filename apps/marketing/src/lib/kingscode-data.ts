/**
 * Authoritative product metadata, supported local agents, Rust crate topology,
 * and release artifacts for the KingsCode marketing site.
 */

export const GITHUB_REPO_URL = "https://github.com/Binary-Brawlers/KingsCode";
export const RELEASES_ALL_URL = `${GITHUB_REPO_URL}/releases`;
export const ACP_SPEC_URL = "https://agentclientprotocol.com";

export interface AgentProviderSpec {
  readonly id: string;
  readonly name: string;
  readonly installSnippet?: string;
  /** What the command below it does. */
  readonly setup: string;
  readonly handoffNote: string;
}

export const AGENT_PROVIDERS: readonly AgentProviderSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    installSnippet: "npm install -g @anthropic-ai/claude-code && claude auth login",
    setup: "Install Claude Code and sign in",
    handoffNote: "Every keystroke rescans the whole notebook. I moved search onto an index that updates as notes change.",
  },
  {
    id: "codex",
    name: "Codex",
    installSnippet: "npm install -g @openai/codex",
    setup: "Install Codex",
    handoffNote:
      "I tested the index Claude wrote. All 31 search tests pass, and a keystroke now takes 12 ms.",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    installSnippet: "agy auth login && agy acp --version",
    setup: "Sign in to Antigravity",
    handoffNote:
      "I searched a 5,000-note notebook in the preview and attached a screenshot of the results.",
  },
  {
    id: "opencode",
    name: "OpenCode",
    installSnippet: "curl -fsSL https://opencode.ai/install | bash",
    setup: "Install OpenCode",
    handoffNote:
      "I reviewed the diff. Renaming a note leaves its old title in the index, so that needs a fix.",
  },
  {
    id: "custom-acp",
    name: "Custom ACP",
    setup: "In Settings, add any agent that supports the Agent Client Protocol.",
    handoffNote:
      "I fixed the rename case OpenCode found and added a test for it.",
  },
];

export type PlatformId = "macos-arm64" | "macos-x64" | "windows-x64" | "linux-x64" | "source";

export interface PlatformDownloadSpec {
  readonly id: PlatformId;
  readonly filenameTemplate: string;
  readonly postInstallCommand?: string;
  /** Installs the latest stable release from a terminal instead of a download. */
  readonly terminalInstallCommand?: string;
}

export const PLATFORM_DOWNLOADS: readonly PlatformDownloadSpec[] = [
  {
    id: "macos-arm64",
    filenameTemplate: "KingsCode-{version}-macos-arm64.dmg",
    terminalInstallCommand: "curl -fsSL https://kingscode.dev/install-desktop.sh | sh",
    postInstallCommand: "xattr -dr com.apple.quarantine /Applications/KingsCode.app",
  },
  {
    id: "macos-x64",
    filenameTemplate: "KingsCode-{version}-macos-x64.dmg",
    terminalInstallCommand: "curl -fsSL https://kingscode.dev/install-desktop.sh | sh",
    postInstallCommand: "xattr -dr com.apple.quarantine /Applications/KingsCode.app",
  },
  {
    id: "windows-x64",
    filenameTemplate: "KingsCode-{version}-windows-x64-setup.exe",
    terminalInstallCommand: "irm https://kingscode.dev/install-desktop.ps1 | iex",
  },
  {
    id: "linux-x64",
    filenameTemplate: "KingsCode-{version}-linux-x64.AppImage",
    postInstallCommand: "chmod +x KingsCode-*.AppImage && ./KingsCode-*.AppImage",
  },
  {
    id: "source",
    filenameTemplate: "git clone https://github.com/Binary-Brawlers/KingsCode.git",
    postInstallCommand:
      "git clone https://github.com/Binary-Brawlers/KingsCode.git && cd KingsCode && pnpm install && pnpm tauri:dev",
  },
];
