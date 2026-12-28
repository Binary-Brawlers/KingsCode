import { describe, expect, it } from "vite-plus/test";
import type { BotKnowledgeEntry } from "@kingscode/protocol";

import {
  classifyUploadKind,
  formatByteSize,
  groupKnowledgeEntries,
  isLikelyUrl,
  knowledgeTagLabel,
  MAX_KNOWLEDGE_FILE_BYTES,
  validateKnowledgeFileSize,
} from "./botKnowledge.logic";

describe("botKnowledge.logic", () => {
  it("classifies images by MIME type or extension", () => {
    expect(classifyUploadKind({ name: "shot", type: "image/png" })).toBe("image");
    expect(classifyUploadKind({ name: "brand-board.WEBP", type: "" })).toBe("image");
    expect(classifyUploadKind({ name: "spec.pdf", type: "application/pdf" })).toBe("file");
    expect(classifyUploadKind({ name: "notes.md", type: "text/markdown" })).toBe("file");
  });

  it("formats byte sizes cleanly", () => {
    expect(formatByteSize(undefined)).toBeNull();
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");
    expect(formatByteSize(25 * 1024)).toBe("25 KB");
    expect(formatByteSize(1.5 * 1024 * 1024)).toBe("1.5 MB");
  });

  it("validates knowledge upload file size limits", () => {
    expect(validateKnowledgeFileSize(0)).not.toBeNull();
    expect(validateKnowledgeFileSize(1024)).toBeNull();
    expect(validateKnowledgeFileSize(MAX_KNOWLEDGE_FILE_BYTES)).toBeNull();
    expect(validateKnowledgeFileSize(MAX_KNOWLEDGE_FILE_BYTES + 1)).not.toBeNull();
  });

  it("detects valid http/https URLs", () => {
    expect(isLikelyUrl("https://github.com/org/repo/blob/main/SKILL.md")).toBe(true);
    expect(isLikelyUrl("http://example.com/docs")).toBe(true);
    expect(isLikelyUrl("file:///etc/passwd")).toBe(false);
    expect(isLikelyUrl("not a url")).toBe(false);
    expect(isLikelyUrl("")).toBe(false);
  });

  it("humanizes known and custom tags", () => {
    expect(knowledgeTagLabel("brand_guide")).toBe("Brand guide");
    expect(knowledgeTagLabel("anti_pattern")).toBe("Anti-pattern");
    expect(knowledgeTagLabel("custom_topic")).toBe("custom topic");
    expect(knowledgeTagLabel(null)).toBeNull();
  });

  it("groups entries by kind", () => {
    const mk = (id: string, kind: BotKnowledgeEntry["kind"]): BotKnowledgeEntry => ({
      id,
      kind,
      title: id,
      createdAt: "2026-01-01T00:00:00Z",
    });
    const grouped = groupKnowledgeEntries([
      mk("f1", "file"),
      mk("i1", "image"),
      mk("l1", "link"),
      mk("d1", "folder"),
      mk("i2", "image"),
    ]);
    expect(grouped.files.map((e) => e.id)).toEqual(["f1"]);
    expect(grouped.images.map((e) => e.id)).toEqual(["i1", "i2"]);
    expect(grouped.links.map((e) => e.id)).toEqual(["l1"]);
    expect(grouped.folders.map((e) => e.id)).toEqual(["d1"]);
  });
});
