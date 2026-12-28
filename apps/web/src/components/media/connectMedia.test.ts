import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { connectHtmlSrcDoc } from "../files/connectHtml";
import {
  connectAddressLabel,
  connectMediaType,
  isConnectUrl,
  readConnectBlob,
  readConnectMediaSrc,
  retainConnectMedia,
} from "./connectMedia";

const URL_A = "https://abc.kc.invalid/api/assets/token/clip.mp4";
const fetchMock = vi.fn<typeof fetch>();
const revoke = vi.fn<(url: string) => void>();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:app/1");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(revoke);
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
  revoke.mockReset();
});

const loaded = (url: string) =>
  new Promise<() => void>((resolve) => {
    const release = retainConnectMedia(url, () => resolve(release));
  });

describe("connect media", () => {
  it("recognizes only synthetic origins", () => {
    expect(isConnectUrl(URL_A)).toBe(true);
    expect(isConnectUrl("https://kc.invalid.example.com/a.png")).toBe(false);
    expect(isConnectUrl("https://example.com/?u=abc.kc.invalid")).toBe(false);
    expect(isConnectUrl("blob:https://abc.kc.invalid/1")).toBe(false);
    expect(isConnectUrl(null)).toBe(false);
  });

  it("names the service instead of a synthetic address", () => {
    expect(connectAddressLabel("https://abc.kc.invalid")).toBe("KingsCode Connect");
    expect(connectAddressLabel("https://vps.example.com")).toBe("https://vps.example.com");
  });

  it("never keeps a type that could run as a page", () => {
    expect(connectMediaType("image/png")).toBe("image/png");
    expect(connectMediaType("text/html; charset=utf-8")).toBe("application/octet-stream");
    expect(connectMediaType("application/xhtml+xml")).toBe("application/octet-stream");
    expect(connectMediaType(null)).toBe("application/octet-stream");
  });

  it("shares one download, keeps media fragments, and revokes after release", async () => {
    fetchMock.mockImplementation(async () => new Response("bytes"));
    const [first, second] = await Promise.all([loaded(URL_A), loaded(`${URL_A}#t=5`)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(URL_A);
    expect(readConnectMediaSrc(`${URL_A}#t=5`)).toBe("blob:app/1#t=5");
    first();
    vi.runAllTimers();
    expect(revoke).not.toHaveBeenCalled();
    second();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith("blob:app/1");
    expect(readConnectMediaSrc(URL_A)).toBeNull();
  });

  it("fetches again after a failure is released", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const release = await loaded(URL_A);
    expect(readConnectMediaSrc(URL_A)).toBe("data:,");
    release();
    vi.runAllTimers();
    fetchMock.mockResolvedValueOnce(new Response("bytes"));
    const releaseRetry = await loaded(URL_A);
    expect(readConnectMediaSrc(URL_A)).toBe("blob:app/1");
    releaseRetry();
  });

  it("puts the page policy ahead of untrusted markup", () => {
    const srcDoc = connectHtmlSrcDoc("<!doctype html><script>x()</script>", null);
    expect(srcDoc.indexOf("Content-Security-Policy")).toBeLessThan(srcDoc.indexOf("<script>"));
    expect(srcDoc).toContain("default-src 'none'");
    expect(srcDoc).not.toContain("script-src");
  });

  it("stops a body that grows past the limit", async () => {
    fetchMock.mockResolvedValueOnce(new Response("too many bytes"));
    await expect(readConnectBlob(URL_A, new AbortController().signal, 4)).rejects.toMatchObject({
      code: "document-too-large",
    });
  });
});
