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
  readonly installSnippet: string;
  readonly summary: string;
  readonly handoffNote: string;
}

export const AGENT_PROVIDERS: readonly AgentProviderSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    installSnippet: "npm install -g @anthropic-ai/claude-code && claude auth login",
    summary:
      "Use your Claude Code login, choose the effort level, and follow subagents as they work.",
    handoffNote: "I found the race in worktree.rs and added four tests that reproduce the failure.",
  },
  {
    id: "codex",
    name: "Codex",
    installSnippet: "npm install -g @openai/codex",
    summary:
      "KingsCode runs the Codex CLI directly. Use your existing account and choose a model from the CLI.",
    handoffNote:
      "I ran the tests against the patch Claude wrote. All four passed, so I opened a draft pull request.",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    installSnippet: "agy auth login && agy acp --version",
    summary:
      "Sign in with the Antigravity CLI to see tool calls, screenshots, and usage in your thread.",
    handoffNote:
      "I opened the preview at localhost:5173 and attached a screenshot of the updated sidebar.",
  },
  {
    id: "opencode",
    name: "OpenCode",
    installSnippet: "curl -fsSL https://opencode.ai/install | bash",
    summary:
      "Keep your OpenCode providers and models. Review each tool call alongside the conversation.",
    handoffNote:
      "I checked the diff against the original bug report and ran the affected tests in the terminal.",
  },
  {
    id: "custom-acp",
    name: "Custom ACP",
    installSnippet: "Settings → Providers → Add custom ACP command",
    summary:
      "Add a local Agent Client Protocol command to use its models, modes, and slash commands.",
    handoffNote:
      "I picked up the plan from the earlier thread and added a test for the remaining edge case.",
  },
];

export interface CrateSpec {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly detail: string;
}

export const ARCHITECTURE_CRATES: readonly CrateSpec[] = [
  {
    id: "desktop",
    path: "apps/desktop",
    title: "Desktop shell",
    detail:
      "The Tauri v2 app starts the local daemon and opens a separate browser view for each thread.",
  },
  {
    id: "daemon",
    path: "crates/daemon",
    title: "Local daemon",
    detail:
      "The Rust daemon connects your desktop to agent sessions over a local socket. It streams updates and replays missed events after a reconnect.",
  },
  {
    id: "agents",
    path: "crates/agents",
    title: "Agent connections",
    detail:
      "Native drivers and the Agent Client Protocol connect to your installed tools. KingsCode reads model choices and sign-in status from each agent.",
  },
  {
    id: "core",
    path: "crates/core",
    title: "Local storage",
    detail:
      "SQLite keeps projects, conversations, and checkpoints on your machine. Larger files and screenshots live in a separate local store.",
  },
  {
    id: "git",
    path: "crates/git",
    title: "Git worktrees",
    detail:
      "KingsCode creates isolated worktrees, watches for file changes, and uses the GitHub CLI for issues and pull requests.",
  },
  {
    id: "pty",
    path: "crates/pty",
    title: "Terminal sessions",
    detail:
      "Each terminal runs a real shell. KingsCode keeps recent output for reconnects and detects local servers for browser previews.",
  },
];

export type PlatformId = "macos-arm64" | "macos-x64" | "windows-x64" | "linux-x64" | "source";

export interface PlatformDownloadSpec {
  readonly id: PlatformId;
  readonly label: string;
  readonly requirement: string;
  readonly filenameTemplate: string;
  readonly extraFormats?: string;
  readonly postInstallTitle: string;
  readonly postInstallCommand?: string;
  readonly postInstallNote: string;
}

export const PLATFORM_DOWNLOADS: readonly PlatformDownloadSpec[] = [
  {
    id: "macos-arm64",
    label: "macOS (Apple Silicon)",
    requirement: "macOS 13.3+ · Apple Silicon",
    filenameTemplate: "KingsCode-{version}-macos-arm64.dmg",
    postInstallTitle: "Unsigned alpha build (Gatekeeper)",
    postInstallCommand: "xattr -dr com.apple.quarantine /Applications/KingsCode.app",
    postInstallNote:
      "Right-click KingsCode.app and choose Open on first launch, or clear the quarantine attribute with the command below.",
  },
  {
    id: "macos-x64",
    label: "macOS (Intel)",
    requirement: "macOS 13.3+ · Intel x86_64",
    filenameTemplate: "KingsCode-{version}-macos-x64.dmg",
    postInstallTitle: "Unsigned alpha build (Gatekeeper)",
    postInstallCommand: "xattr -dr com.apple.quarantine /Applications/KingsCode.app",
    postInstallNote:
      "Right-click KingsCode.app and choose Open on first launch, or clear the quarantine attribute with the command below.",
  },
  {
    id: "windows-x64",
    label: "Windows (x64)",
    requirement: "Windows 10 / 11 · x86_64",
    filenameTemplate: "KingsCode-{version}-windows-x64-setup.exe",
    postInstallTitle: "Unsigned alpha build (SmartScreen)",
    postInstallNote:
      "If Windows SmartScreen warns on first launch, click More info and then choose Run anyway. Verify hashes against SHA256SUMS.txt.",
  },
  {
    id: "linux-x64",
    label: "Linux (x64)",
    requirement: "Ubuntu / Fedora / Arch · AppImage, .deb, .rpm",
    filenameTemplate: "KingsCode-{version}-linux-x64.AppImage",
    extraFormats: "Also available as .deb and .rpm on GitHub Releases",
    postInstallTitle: "Make AppImage executable",
    postInstallCommand: "chmod +x KingsCode-*.AppImage && ./KingsCode-*.AppImage",
    postInstallNote:
      "Every release ships SHA256SUMS.txt so you can verify the AppImage, .deb, or .rpm archive before launching.",
  },
  {
    id: "source",
    label: "Build from Source",
    requirement: "Rust 1.85+ (Edition 2024) · Node 22+ · pnpm 12",
    filenameTemplate: "git clone https://github.com/Binary-Brawlers/KingsCode.git",
    postInstallTitle: "Clone and launch with Tauri dev",
    postInstallCommand:
      "git clone https://github.com/Binary-Brawlers/KingsCode.git && cd KingsCode && pnpm install && pnpm tauri:dev",
    postInstallNote:
      "Run pnpm tauri:build to produce a local release bundle, or pnpm check to run Clippy, Rust tests, and protocol drift checks.",
  },
];
