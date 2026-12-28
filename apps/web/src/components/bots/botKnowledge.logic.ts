import type { BotKnowledgeEntry, BotKnowledgeKind } from "@kingscode/protocol";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

/** Matches the daemon: an upload travels base64-encoded in one message of at most 4 MiB. */
export const MAX_KNOWLEDGE_FILE_BYTES = 3_000_000;

export const IMAGE_TAGS = [
  "reference",
  "brand_guide",
  "inspiration",
  "current_ui",
  "anti_pattern",
] as const;

export type ImageReferenceTag = (typeof IMAGE_TAGS)[number];

const IMAGE_TAG_LABELS = {
  reference: msg("Reference"),
  brand_guide: msg("Brand guide"),
  inspiration: msg("Inspiration"),
  current_ui: msg("Current UI"),
  anti_pattern: msg("Anti-pattern"),
  skill_asset: msg("Skill asset"),
} as const;

function isKnownTag(tag: string): tag is keyof typeof IMAGE_TAG_LABELS {
  return Object.hasOwn(IMAGE_TAG_LABELS, tag);
}

export function knowledgeTagLabel(
  tag: string | null | undefined,
  resolve: MessageResolver = m,
): string | null {
  if (!tag) return null;
  if (isKnownTag(tag)) return resolve(IMAGE_TAG_LABELS[tag]);
  const fallback = tag.replace(/[_-]+/g, " ").trim();
  return fallback.length > 0 ? fallback : null;
}

const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif", ".bmp"];

/** Classifies a picked or dropped file as `"image"` or `"file"`. */
export function classifyUploadKind(file: {
  readonly name: string;
  readonly type: string;
}): "image" | "file" {
  if (file.type.toLowerCase().startsWith("image/")) return "image";
  const lower = file.name.toLowerCase();
  if (IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext))) return "image";
  return "file";
}

/** Formats a byte count cleanly for compact UI badges. */
export function formatByteSize(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Returns an error message when a file exceeds the 3 MB upload cap, or null when valid. */
export function validateKnowledgeFileSize(size: number): string | null {
  if (size <= 0) return "File is empty.";
  if (size > MAX_KNOWLEDGE_FILE_BYTES) {
    return "File exceeds the 3 MB knowledge upload limit.";
  }
  return null;
}

/** Quick client-side check for public HTTP(S) URLs before calling the daemon. */
export function isLikelyUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Reads a browser `File` into a raw base64 string (without the `data:...;base64,` prefix). */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error(`Could not encode ${file.name}.`));
        return;
      }
      const comma = reader.result.indexOf(",");
      resolve(comma >= 0 ? reader.result.slice(comma + 1) : reader.result);
    };
    reader.onerror = () => {
      reject(new Error(`Could not read ${file.name}.`));
    };
    reader.readAsDataURL(file);
  });
}

/** Groups knowledge entries by kind while preserving order within each group. */
export function groupKnowledgeEntries(entries: ReadonlyArray<BotKnowledgeEntry>): {
  readonly images: ReadonlyArray<BotKnowledgeEntry>;
  readonly files: ReadonlyArray<BotKnowledgeEntry>;
  readonly links: ReadonlyArray<BotKnowledgeEntry>;
  readonly folders: ReadonlyArray<BotKnowledgeEntry>;
} {
  const buckets: Record<BotKnowledgeKind, BotKnowledgeEntry[]> = {
    image: [],
    file: [],
    link: [],
    folder: [],
  };
  for (const entry of entries) {
    buckets[entry.kind].push(entry);
  }
  return {
    images: buckets.image,
    files: buckets.file,
    links: buckets.link,
    folders: buckets.folder,
  };
}
