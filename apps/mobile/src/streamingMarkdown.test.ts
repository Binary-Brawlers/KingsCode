import assert from "node:assert/strict";
import { test } from "node:test";

import { createMarkdownParser } from "./streamingMarkdown.ts";

function withoutPositions(blocks: unknown) {
  return JSON.parse(
    JSON.stringify(blocks, (key, value: unknown) => (key === "position" ? undefined : value)),
  ) as unknown;
}

const replies = {
  mixed: `# Plan

Intro with **bold**, \`code\` and [a link](https://example.com).
#not a heading
Setext title
---

1. First

   Nested paragraph

       indented code
2. Second
- other list
  - [ ] task
  - [x] done

> quote
lazy line

    indented block

| a | b |
| - | :-: |
| 1 | 2 |

\`\`\`ts
const a = 1;

# not a heading
\`\`\`
***
<div>

html</div>

* * *
Last *line`,
  // Each last line first looks like a new block, then turns into a continuation.
  continuations: `text
#hash
- item
***bold***
> quote
\`\`\`not\`a fence
end`,
  definitions: `See [docs] and a note[^1].

Another paragraph.

[docs]: https://example.com
[^1]: The note.

- [nested]: https://example.com

Uses [nested].`,
};

for (const [name, reply] of Object.entries(replies)) {
  test(`streams ${name} markdown to the same blocks as a full parse`, () => {
    for (const chunkSize of [1, 7]) {
      const parseStreaming = createMarkdownParser();
      for (let length = 0; length <= reply.length; length += chunkSize) {
        const text = reply.slice(0, length);
        assert.deepEqual(
          withoutPositions(parseStreaming(text)),
          withoutPositions(createMarkdownParser()(text)),
          `after ${JSON.stringify(text.slice(-30))}`,
        );
      }
    }
  });
}

test("parses replaced text from the start", () => {
  const parse = createMarkdownParser();
  parse("One\n\nTwo\n\nThree");
  assert.deepEqual(
    withoutPositions(parse("# New")),
    withoutPositions(createMarkdownParser()("# New")),
  );
});
