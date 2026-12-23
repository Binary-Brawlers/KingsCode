import { useId } from "react";

/** A small "?" that explains the words next to it on hover, focus or tap. */
export function Tip({ about, children }: { about: string; children: string }) {
  const id = useId();
  return (
    <span className="tip">
      <button type="button" aria-label={`About ${about}`} aria-describedby={id}>?</button>
      <span role="tooltip" id={id}>{children}</span>
    </span>
  );
}
