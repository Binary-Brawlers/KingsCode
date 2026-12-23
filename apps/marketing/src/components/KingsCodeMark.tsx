import { useId, type SVGProps } from "react";

import {
  KINGSCODE_BRAND_GRADIENT,
  KINGSCODE_CROWN_PATHS,
  KINGSCODE_CROWN_VIEW_BOX,
} from "./kingscodeCrown";
import {
  KINGSCODE_LOGO_CROWN,
  KINGSCODE_LOGO_DOT,
  KINGSCODE_LOGO_GRADIENT,
  KINGSCODE_LOGO_LETTERS,
  KINGSCODE_LOGO_VIEW_BOX,
} from "./kingscodeLogo";

/**
 * The KingsCode crown mark from the official brand assets.
 * `currentColor` by default; `tone="brand"` paints it in the royal gradient.
 */
export function KingsCodeCrown({
  tone = "mono",
  ...props
}: SVGProps<SVGSVGElement> & { readonly tone?: "mono" | "brand" }) {
  const gradientId = `${useId().replaceAll(":", "")}-crown`;
  const { width, height } = KINGSCODE_CROWN_VIEW_BOX;
  return (
    <svg
      {...props}
      viewBox={`0 0 ${width} ${height}`}
      fill={tone === "brand" ? `url(#${gradientId})` : "currentColor"}
      xmlns="http://www.w3.org/2000/svg"
    >
      {tone === "brand" ? (
        <defs>
          <linearGradient
            id={gradientId}
            x1="0"
            y1={height}
            x2="0"
            y2="0"
            gradientUnits="userSpaceOnUse"
          >
            <stop stopColor={KINGSCODE_BRAND_GRADIENT.from} />
            <stop offset="1" stopColor={KINGSCODE_BRAND_GRADIENT.to} />
          </linearGradient>
        </defs>
      ) : null}
      {KINGSCODE_CROWN_PATHS.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

/**
 * The full KingsCode logo. The lettering takes the text colour around it, so
 * it is the black version on light backgrounds and the white one on dark.
 */
export function KingsCodeLogo(props: SVGProps<SVGSVGElement>) {
  const gradientId = `${useId().replaceAll(":", "")}-logo`;
  const { width, height } = KINGSCODE_LOGO_VIEW_BOX;
  const { y1, y2, from, to } = KINGSCODE_LOGO_GRADIENT;
  return (
    <svg
      role="img"
      aria-label="KingsCode"
      {...props}
      viewBox={`0 0 ${width} ${height}`}
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={gradientId}
          x1="0"
          y1={y1}
          x2="0"
          y2={y2}
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor={from} />
          <stop offset="1" stopColor={to} />
        </linearGradient>
      </defs>
      <g fill={`url(#${gradientId})`}>
        {KINGSCODE_LOGO_CROWN.map((d) => (
          <path key={d} d={d} />
        ))}
      </g>
      {KINGSCODE_LOGO_LETTERS.map((d) => (
        <path key={d} d={d} />
      ))}
      <circle {...KINGSCODE_LOGO_DOT} />
    </svg>
  );
}

/** GitHub invertocat vector mark. */
export function GitHubMark({ className = "h-4 w-4" }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
      />
    </svg>
  );
}
