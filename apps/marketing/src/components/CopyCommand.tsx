"use client";

import { Check, Copy } from "./LineIcons";
import { useEffect, useRef, useState } from "react";

export function CopyCommand({ command }: { command: string }) {
  const [feedback, setFeedback] = useState("");
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setFeedback("Copied");
      document.dispatchEvent(new Event("command-copied"));
    } catch {
      setFeedback("Select the text to copy");
    }
    // Restart the reset window so a rapid second click is not cleared by the first.
    window.clearTimeout(reset.current);
    reset.current = window.setTimeout(() => setFeedback(""), 2200);
  }
  return (
    <div className="command">
      <code>{command}</code>
      <button type="button" onClick={copy} aria-label="Copy command">
        {feedback === "Copied" ? <Check size={16} /> : <Copy size={16} />}
        <span role="status">{feedback}</span>
      </button>
    </div>
  );
}
