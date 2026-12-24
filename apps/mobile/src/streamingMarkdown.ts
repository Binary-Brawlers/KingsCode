// Parses chat markdown, reusing the finished blocks of a reply that is still growing.
import type { RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const markdownParser = unified().use(remarkParse).use(remarkGfm).freeze();

/** Link and footnote definitions change how earlier blocks parse, so they rule out reuse. */
const DEFINITION = /^[ >\t]*(?:(?:[-+*]|\d+[.)])[ \t]+)*\[[^\]]+\]:/mu;

/**
 * Creates a parser for one message. When the new text only extends the previous text, it parses
 * from the last two blocks: the next characters can still turn an unfinished last line into part
 * of the block above it. Node positions are relative to where that parse started.
 */
export function createMarkdownParser() {
  let previousText = "";
  let blocks: readonly RootContent[] = [];
  /** Where each block's first line starts in the text. */
  let blockOffsets: readonly number[] = [];

  return (text: string): readonly RootContent[] => {
    const canReuse = text.startsWith(previousText) && !DEFINITION.test(text);
    const reusedCount = canReuse ? Math.max(0, blocks.length - 2) : 0;
    const parseFrom = reusedCount > 0 ? (blockOffsets[reusedCount] ?? 0) : 0;
    const parsed = markdownParser.parse(text.slice(parseFrom)).children;
    // Start at the line, because the indentation before a block can decide its type.
    const parsedOffsets = parsed.map(
      ({ position }) => text.lastIndexOf("\n", parseFrom + (position?.start.offset ?? 0) - 1) + 1,
    );
    blocks = [...blocks.slice(0, reusedCount), ...parsed];
    blockOffsets = [...blockOffsets.slice(0, reusedCount), ...parsedOffsets];
    previousText = text;
    return blocks;
  };
}
