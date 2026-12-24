# KingsCode stats

Public usage dashboard at [stats.kingscode.dev](https://stats.kingscode.dev): a static page with no build
step. It draws one file, `/stats.json`, which [`workers/stats`](../../workers/stats/src/index.mjs) writes
daily at 06:00 UTC from the telemetry archive and GitHub, covering complete days through yesterday.

- **Deploy the page:** publish this folder to KingsCode Cloud as a static site with publish directory `.`.
- **Deploy the Worker** (the data and the domain): run `npx wrangler deploy` in `workers/stats`.
- **Test the Worker:** `node --test workers/stats/test/index.test.mjs`.
