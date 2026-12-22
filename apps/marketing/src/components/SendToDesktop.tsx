"use client";

import { useState } from "react";
import { ArrowUpRight } from "./LineIcons";

const LINK = { title: "KingsCode", url: "https://kingscode.dev" };

/** Phones can't run the app, so hand the link over to the visitor's computer. */
export function SendToDesktop() {
  const [note, setNote] = useState("");

  async function send() {
    if (navigator.share) {
      // Closing the share sheet rejects; that is a choice, not an error.
      await navigator.share(LINK).catch(() => {});
      return;
    }
    try {
      await navigator.clipboard.writeText(LINK.url);
      setNote("Link copied");
    } catch {
      setNote("Visit kingscode.dev");
    }
  }

  return (
    <button type="button" className="button primary send-to-desktop" onClick={send}>
      <ArrowUpRight size={18} />
      <span aria-live="polite">{note || "Send to my computer"}</span>
    </button>
  );
}
