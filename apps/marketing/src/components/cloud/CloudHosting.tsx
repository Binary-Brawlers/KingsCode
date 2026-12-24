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
    <svg className="pixel-icon" viewBox={`0 0 16 ${rows.length}`} shapeRendering="crispEdges" aria-hidden="true">
      {rows.flatMap((row, y) =>
        // Join equal neighbours into one bar.
        [...row.matchAll(/([a-d])\1*/g)].map((run) => (
          <rect key={`${y}-${run.index}`} className={run[1]} x={run.index} y={y} width={run[0].length} height={1} />
        )),
      )}
    </svg>
  );
}

const TILES = [
  {
    icon: "site",
    name: "Websites",
    detail: "Portfolios, landing pages, docs and other static sites.",
  },
  {
    icon: "server",
    name: "Apps with a server",
    detail: "Next.js apps, APIs and dashboards.",
  },
  {
    icon: "database",
    name: "Databases",
    detail: "Your agent sets them up. Backups run every day.",
  },
  {
    icon: "logs",
    name: "Logs and restarts",
    detail: "See an app’s logs and restart it from the same thread.",
  },
] as const;

export function CloudHosting() {
  return (
    <section className="cloud-hosting" id="hosting" aria-labelledby="cloud-hosting-title">
      <h2 id="cloud-hosting-title" className="cloud-wide" data-in="">What you can host</h2>
      <ul data-in="">
        {TILES.map(({ icon, name, detail }) => (
          <li key={name} className={`tile tile-${icon}`}>
            <PixelIcon name={icon} />
            <h3>{name}</h3>
            <p>{detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
