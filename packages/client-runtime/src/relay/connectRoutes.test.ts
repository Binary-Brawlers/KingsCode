import { expect, it } from "vite-plus/test";
import { orderedConnectRoutes } from "./connectRoutes.ts";

it("prefers local HTTPS over tailnet and public origins and excludes credentials and paths", () => {
  expect(
    orderedConnectRoutes([
      "https://public.test",
      "https://host.ts.net",
      "https://10.0.0.1:9443",
      "https://host.ts.net",
      "http://phone.local",
      "http://192.168.1.15:3773",
      "http://public.test",
      "https://user@site.test",
      "https://site.test/a",
      "invalid",
    ]),
  ).toEqual([
    "https://10.0.0.1:9443",
    "http://192.168.1.15:3773",
    "https://host.ts.net",
    "https://public.test",
  ]);
});
