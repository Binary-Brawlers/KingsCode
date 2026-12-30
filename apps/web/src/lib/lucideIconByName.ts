/* oxlint-disable eslint/no-restricted-imports -- Resolves saved project icons by name, so it needs the whole set. */
// Import lazily: one chunk holds all Phosphor icons for project/group icon overrides.
import * as Phosphor from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";

const phosphorExports: Record<string, unknown> = Phosphor;

// Maps legacy saved Lucide kebab-case icon names to Phosphor PascalCase base names.
const LEGACY_LUCIDE_ALIASES: Readonly<Record<string, string>> = {
  "activity": "Pulse",
  "alert-triangle": "Warning",
  "at-sign": "At",
  "audio-lines": "Waveform",
  "blocks": "SquaresFour",
  "bot": "Robot",
  "box": "Cube",
  "cable": "PlugsConnected",
  "check-circle-2": "CheckCircle",
  "chevron-down": "CaretDown",
  "chevron-left": "CaretLeft",
  "chevron-right": "CaretRight",
  "chevron-up": "CaretUp",
  "circle-alert": "WarningCircle",
  "circle-check": "CheckCircle",
  "circle-help": "Question",
  "cloud-cog": "Cloud",
  "code-2": "CodeSimple",
  "external-link": "ArrowSquareOut",
  "file-diff": "GitDiff",
  "file-json": "BracketsCurly",
  "file-search": "FileMagnifyingGlass",
  "file-spreadsheet": "FileXls",
  "film": "FilmStrip",
  "flask-conical": "Flask",
  "folder-code": "Folder",
  "folder-git": "FolderSimple",
  "folder-git-2": "FolderDashed",
  "folder-tree": "TreeView",
  "gamepad-2": "GameController",
  "globe-2": "GlobeHemisphereWest",
  "help-circle": "Question",
  "history": "ClockCounterClockwise",
  "home": "House",
  "inbox": "Tray",
  "key-round": "Key",
  "languages": "Translate",
  "layers": "Stack",
  "layers-3": "Stack",
  "layout-dashboard": "SquaresFour",
  "list-filter": "FunnelSimple",
  "list-todo": "CheckSquareOffset",
  "list-tree": "TreeStructure",
  "loader-circle": "CircleNotch",
  "mail": "Envelope",
  "message-circle": "ChatCircle",
  "message-square": "Chat",
  "messages-square": "Chats",
  "mic": "Microphone",
  "music": "MusicNotes",
  "palette": "Palette",
  "pen-tool": "PenNib",
  "pencil": "PencilSimple",
  "pin": "PushPin",
  "radio-tower": "Broadcast",
  "refresh-cw": "ArrowsClockwise",
  "rocket": "RocketLaunch",
  "save": "FloppyDisk",
  "search": "MagnifyingGlass",
  "send": "PaperPlaneTilt",
  "server": "HardDrives",
  "settings": "GearSix",
  "settings-2": "FadersHorizontal",
  "smartphone": "DeviceMobile",
  "sparkles": "Sparkle",
  "square-pen": "NotePencil",
  "trash-2": "Trash",
  "workflow": "FlowArrow",
  "zap": "Lightning",
};

function toPascalName(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function toKebabName(pascalBase: string): string {
  return (pascalBase.match(/[A-Z][a-z]*|[0-9]+[a-z]*/g) ?? []).join("-").toLowerCase();
}

const iconEntries: ReadonlyArray<readonly [string, Icon]> = Object.entries(phosphorExports)
  .filter(([key, value]) => key.endsWith("Icon") && key !== "Icon" && typeof value === "object" && value !== null)
  .map(([key, value]) => [key.slice(0, -4), value as Icon] as const);

const iconByPascalBase = new Map<string, Icon>(iconEntries);

export const lucideIconNames: ReadonlyArray<string> = iconEntries
  .map(([base]) => toKebabName(base))
  .toSorted();

export function lucideIconByName(name: string): Icon | undefined {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return undefined;
  const direct = iconByPascalBase.get(toPascalName(normalized));
  if (direct) return direct;
  const aliasBase = LEGACY_LUCIDE_ALIASES[normalized];
  return aliasBase ? iconByPascalBase.get(aliasBase) : undefined;
}
