/** HTTP LAN addresses are for the encrypted WebSocket transport only. */
export function orderedConnectRoutes(routes: readonly string[]): string[] {
  const rank = (origin: string) => {
    const host = new URL(origin).hostname;
    if (/\.local$|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^\[f[cd]/i.test(host)) return 0;
    return host.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
      ? 1
      : 2;
  };
  return [...new Set(routes)]
    .filter((route) => {
      try {
        const url = new URL(route);
        return (
          url.origin === route &&
          (url.protocol === "https:" ||
            (url.protocol === "http:" &&
              /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname) &&
              /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)))
        );
      } catch {
        return false;
      }
    })
    .sort((a, b) => rank(a) - rank(b));
}
