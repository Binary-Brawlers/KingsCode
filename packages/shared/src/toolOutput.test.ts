import { describe, expect, it } from "vite-plus/test";

import {
  compactDynamicToolOutput,
  compactKingsCodeMcpToolOutput,
  MAX_TOOL_OUTPUT_IMAGES,
  omitToolOutputImageData,
  sentMediaFromToolItem,
  toolOutputImages,
} from "./toolOutput.ts";

describe("toolOutputImages", () => {
  it("preserves optional label and sourcePath metadata when reading or omitting image data", () => {
    const block = {
      type: "image",
      mimeType: "image/png",
      data: "AAAA",
      label: "muse_01.png",
      sourcePath: "C:\\refs\\muse_01.png",
    };
    expect(toolOutputImages([block])).toEqual([
      {
        mimeType: "image/png",
        data: "AAAA",
        label: "muse_01.png",
        sourcePath: "C:\\refs\\muse_01.png",
      },
    ]);
    expect(omitToolOutputImageData([block])).toEqual([
      {
        type: "image",
        mimeType: "image/png",
        label: "muse_01.png",
        sourcePath: "C:\\refs\\muse_01.png",
      },
    ]);
  });

  it("skips unsafe MIME types that must not be served inline", () => {
    expect(
      toolOutputImages([
        { type: "image", data: "AAAA", mimeType: "image/svg+xml" },
        { type: "image", data: "AAAA", mimeType: "text/html" },
      ]),
    ).toEqual([]);
  });
});

describe("sentMediaFromToolItem", () => {
  it("parses sentMedia from send_to_user outputs and rejects unsupported types", () => {
    const payload = JSON.stringify({
      sentMessage: "Look at these",
      sentMedia: [
        {
          attachmentId: "blob-img",
          kind: "image",
          mimeType: "image/png",
          name: "frame.png",
          caption: "Opening frame",
          sourcePath: "/repo/frame.png",
        },
        {
          attachmentId: "blob-vid",
          kind: "video",
          mimeType: "video/mp4",
          name: "clip.mp4",
        },
        {
          attachmentId: "blob-svg",
          kind: "image",
          mimeType: "image/svg+xml",
          name: "bad.svg",
        },
      ],
      delivered: true,
    });
    const expected = [
      {
        attachmentId: "blob-img",
        kind: "image",
        mimeType: "image/png",
        name: "frame.png",
        caption: "Opening frame",
        sourcePath: "/repo/frame.png",
      },
      {
        attachmentId: "blob-vid",
        kind: "video",
        mimeType: "video/mp4",
        name: "clip.mp4",
      },
    ];
    expect(
      sentMediaFromToolItem({ toolName: "mcp__kingscode__send_to_user", output: payload }),
    ).toEqual(expected);
    expect(compactKingsCodeMcpToolOutput("kingscode.send_to_user", payload)).toEqual({
      sentMessage: "Look at these",
      sentMedia: expected,
    });
    expect(
      sentMediaFromToolItem({
        toolName: "send_to_user",
        output: { isError: true, content: payload },
      }),
    ).toBeUndefined();
    expect(sentMediaFromToolItem({ toolName: "other_tool", output: payload })).toBeUndefined();
  });

  it("counts name length in characters, as the daemon does", () => {
    const media = {
      attachmentId: "blob-emoji",
      kind: "image" as const,
      mimeType: "image/png",
      name: `${"\u{1F3AC}".repeat(18)}${"a".repeat(178)}.png`,
    };
    expect(compactDynamicToolOutput({ sentMedia: [media] })).toEqual({ sentMedia: [media] });
  });

  it("trims sourcePath first and drops sentMedia if compact metadata still exceeds 8 KiB", () => {
    const withLongPaths = Array.from({ length: 5 }, (_, index) => ({
      attachmentId: `blob-${index}`,
      kind: "image" as const,
      mimeType: "image/png",
      name: `frame-${index}.png`,
      sourcePath: `/repo/${"a".repeat(1_800)}.png`,
    }));
    expect(compactDynamicToolOutput({ sentMedia: withLongPaths })).toEqual({
      sentMedia: withLongPaths.map(({ sourcePath: _sourcePath, ...rest }) => rest),
    });

    const tooLargeEvenWithoutPaths = Array.from({ length: MAX_TOOL_OUTPUT_IMAGES }, (_, index) => ({
      attachmentId: `blob-${index}-${"x".repeat(200)}`,
      kind: "image" as const,
      mimeType: "image/png",
      name: `frame-${"n".repeat(180)}.png`,
      caption: "c".repeat(290),
      sourcePath: `/repo/${"p".repeat(1_000)}.png`,
    }));
    expect(
      compactDynamicToolOutput({
        sentMessage: "m".repeat(4_000),
        sentMedia: tooLargeEvenWithoutPaths,
      }),
    ).toEqual({
      sentMessage: "m".repeat(4_000),
    });
  });
});
