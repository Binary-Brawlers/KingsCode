import type { ReactNode } from "react";
import { CLOUD_URL } from "@/lib/cloud";
import { ArrowDownToLine, ArrowUpRight } from "../LineIcons";

/**
 * The islands, by day or night to match the site theme. Each piece sits in a
 * full-size layer that drifts with the scroll (see CloudMotion).
 */
export function Sky({ children }: { children?: ReactNode }) {
  return (
    <div className="sky" aria-hidden="true">
      <i className="sky-stars" />
      <i data-drift="0.34">
        <i className="sky-cloud one" />
      </i>
      <i data-drift="0.12">
        <i className="sky-cloud two" />
      </i>
      <i data-drift="0.48">
        <i className="sky-cloud three" />
      </i>
      {children}
      <i className="sky-sea" />
    </div>
  );
}

export function CloudActions() {
  return (
    <div className="cloud-actions">
      <a className="button primary" href={CLOUD_URL}>
        Open KingsCode Cloud <ArrowUpRight size={18} />
      </a>
      <a className="button secondary" href="/#download">
        <ArrowDownToLine size={18} /> Download KingsCode
      </a>
    </div>
  );
}

export function CloudHero() {
  return (
    <section className="cloud-hero" aria-labelledby="cloud-headline">
      <Sky>
        <i data-drift="0.42">
          <i className="sky-islet" />
        </i>
        <i data-drift="0.24">
          <i className="sky-isles" />
        </i>
      </Sky>
      <div className="cloud-hero-copy">
        <h1 id="cloud-headline">
          Say “deploy”.
          <br />
          It’s online.
        </h1>
        <p>
          KingsCode Cloud hosts what you build in KingsCode. Ask any agent to put your project
          online, with no servers to set up.
        </p>
        <CloudActions />
      </div>
    </section>
  );
}
