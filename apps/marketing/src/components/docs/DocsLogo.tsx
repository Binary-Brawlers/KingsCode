"use client";

import { KingsCodeLogo } from "@/components/KingsCodeMark";

/**
 * The layout shows its title twice, once for phones. As a client component each
 * copy gets its own gradient ID, so hiding one doesn't unpaint the other's crown.
 */
export function DocsLogo() {
  return <KingsCodeLogo className="docs-logo" role="img" aria-label="KingsCode home" />;
}
