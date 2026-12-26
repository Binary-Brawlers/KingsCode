import type { HtmlRenderTheme } from "@kingscode/shared/htmlRender";

const POLICY =
  "default-src 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/**
 * Wraps an untrusted page for a script-free `srcdoc` frame. The policy comes before the page's own
 * markup, which the parser merges into this document, so nothing in the page can load ahead of it.
 */
export function connectHtmlSrcDoc(html: string, theme: HtmlRenderTheme | null): string {
  const variables = Object.entries(theme?.variables ?? {})
    .filter(([name]) => /^--[a-z0-9-]+$/.test(name))
    .map(([name, value]) => `${name}:${value.replace(/[;{}<>]/g, "")};`)
    .join("");
  // Last, so it wins over the default palette the page carries.
  const themeStyle =
    theme === null ? "" : `<style>:root{color-scheme:${theme.appearance};${variables}}</style>`;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><base target="_blank">${html}${themeStyle}`;
}
