import { afterEach, expect, it, vi } from "vite-plus/test";

import { downloadUrl } from "./downloadUrl";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("saves a copy of the file, not the link to it", async () => {
  vi.useFakeTimers();
  const anchor = { href: "", download: "", click: vi.fn() };
  vi.stubGlobal("document", { createElement: () => anchor });
  vi.stubGlobal("fetch", async () => new Response("notes"));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:copy");

  await downloadUrl("http://127.0.0.1:4000/assets/1", "notes.txt");

  expect(anchor).toMatchObject({ href: "blob:copy", download: "notes.txt" });
  expect(anchor.click).toHaveBeenCalledOnce();
});

it("fails instead of saving an error page as the file", async () => {
  vi.stubGlobal("fetch", async () => new Response("gone", { status: 404 }));
  await expect(downloadUrl("http://127.0.0.1:4000/assets/1", "notes.txt")).rejects.toThrow("404");
});
