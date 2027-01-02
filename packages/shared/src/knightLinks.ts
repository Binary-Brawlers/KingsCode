export interface ParsedKnightLink {
  readonly botId: string;
  readonly tab?: "overview" | "chat" | "setup";
  readonly section?: string;
}

export function parseKnightLinkHref(href: string): ParsedKnightLink | null {
  // Match the raw authority so URL normalization cannot hide traversal or lowercase an id.
  const match = /^kingscode-knight:\/\/([A-Za-z0-9_-]{1,128})(?:\?([a-z0-9_=&-]+))?$/.exec(href);
  if (!match?.[1]) return null;
  let tab: ParsedKnightLink["tab"];
  let section: string | undefined;
  if (match[2]) {
    for (const field of match[2].split("&")) {
      const [key, value, extra] = field.split("=");
      if (!value || extra !== undefined) return null;
      if (
        key === "tab" &&
        !tab &&
        (value === "overview" || value === "chat" || value === "setup")
      ) {
        tab = value;
      } else if (key === "section" && !section && /^[a-z0-9_-]{1,64}$/.test(value)) {
        section = value;
      } else {
        return null;
      }
    }
  }
  return { botId: match[1], ...(tab && { tab }), ...(section && { section }) };
}
