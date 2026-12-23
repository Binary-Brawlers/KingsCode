import { STARTER, estimate, formatDollars } from "@/lib/cloud";

/*
 * What Cloud can host: four flat colour fields with icons drawn on the same
 * square grid as the kingdom. They are vectors, so they stay sharp anywhere.
 */

// Each character is one square: . empty, a-d the tile's own colours.
const ICONS = {
  site: [
    "................",
    ".aaaaaaaaaaaaaa.",
    ".abababaaaaaaaa.",
    ".aaaaaaaaaaaaaa.",
    ".cccccccccccccc.",
    ".cddddddddcbbbc.",
    ".cddddddddcbbbc.",
    ".cccccccccccccc.",
    ".cddddcddddcddc.",
    ".cddddcddddcddc.",
    ".cddddcddddcddc.",
    ".cccccccccccccc.",
    ".cbbbbbbccccccc.",
    ".cccccccccccccc.",
    "................",
  ],
  server: [
    "................",
    ".aaaaaaaaaaaaaa.",
    ".acacaaaabbbbba.",
    ".aaaaaaaaaaaaaa.",
    ".dddddddddddddd.",
    "................",
    ".aaaaaaaaaaaaaa.",
    ".acacaaaabbbbba.",
    ".aaaaaaaaaaaaaa.",
    ".dddddddddddddd.",
    "................",
    ".aaaaaaaaaaaaaa.",
    ".adacaaaabbbbba.",
    ".aaaaaaaaaaaaaa.",
    ".dddddddddddddd.",
  ],
  database: [
    "...aaaaaaaaaa...",
    "..aaaaaaaaaaaa..",
    "..baaaaaaaaaab..",
    "..bbbbbbbbbbcc..",
    "...bbbbbbbbcc...",
    "...aaaaaaaaaa...",
    "..aaaaaaaaaaaa..",
    "..baaaaaaaaaab..",
    "..bbbbbbbbbbcc..",
    "...bbbbbbbbcc...",
    "...aaaaaaaaaa...",
    "..aaaaaaaaaaaa..",
    "..baaaaaaaaaab..",
    "..bbbbbbbbbbcc..",
    "...bbbbbbbbcc...",
  ],
  logs: [
    "................",
    ".bbbbbbbbbbbbbb.",
    ".bbbbbbbbbbbbbb.",
    ".baabbbbbbbbbbb.",
    ".bbaabccccccbbb.",
    ".baabbbbbbbbbbb.",
    ".bbbbbbbbbbbbbb.",
    ".bddddddddbbbbb.",
    ".bbbbbbbbbbbbbb.",
    ".bddddddddddddb.",
    ".bbbbbbbbbbbbbb.",
    ".bddddddbbbbbbb.",
    ".bbbbbbbbbbbbbb.",
    ".bbbbbbbbbbbbbb.",
    "................",
  ],
} as const;

function PixelIcon({ name }: { name: keyof typeof ICONS }) {
  const rows = ICONS[name];
  return (
    <svg
      className="pixel-icon"
      viewBox={`0 0 16 ${rows.length}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      {rows.flatMap((row, y) =>
        // Join equal neighbours into one bar.
        [...row.matchAll(/([a-d])\1*/g)].map((run) => (
          <rect
            key={`${y}-${run.index}`}
            className={run[1]}
            x={run.index}
            y={y}
            width={run[0].length}
            height={1}
          />
        )),
      )}
    </svg>
  );
}

const TILES = [
  {
    icon: "site",
    name: "Websites",
    detail: "Portfolios, landing pages, docs and anything else that builds to plain files.",
    cost: "Free for three at a time",
  },
  {
    icon: "server",
    name: "Apps with a server",
    detail: "Next.js, APIs and dashboards that need something running behind them.",
    cost: `From ${formatDollars(estimate(STARTER).total)} for 30 days`,
  },
  {
    icon: "database",
    name: "Databases",
    detail: "Set up by your agent, next to the app that needs them.",
    cost: "Daily backups included",
  },
  {
    icon: "logs",
    name: "Logs and restarts",
    detail:
      "Ask what went wrong. Your agent reads the logs and ships the fix from the same thread.",
    cost: "Included with every app",
  },
] as const;

export function CloudHosting() {
  return (
    <section className="cloud-hosting" id="hosting" aria-labelledby="cloud-hosting-title">
      <h2 id="cloud-hosting-title" className="cloud-wide" data-in="">
        Room for the whole project.
      </h2>
      <ul data-in="">
        {TILES.map(({ icon, name, detail, cost }) => (
          <li key={name} className={`tile tile-${icon}`}>
            <PixelIcon name={icon} />
            <h3>{name}</h3>
            <p>{detail}</p>
            <b>{cost}</b>
          </li>
        ))}
      </ul>
    </section>
  );
}
