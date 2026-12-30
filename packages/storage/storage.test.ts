import { afterEach, describe, it, expect, vi } from "vite-plus/test";
import { createStorage, StorageError } from "./src/index.js";
import { createUploadHandler, upload } from "./src/server.js";
import { uploadFiles } from "./src/react.js";

const key = "kcst_" + "a".repeat(64);
const options = { key, baseUrl: "https://fake.test" };
const input = { name: "picture.png", content_type: "image/png", size_bytes: 4 };
const file = {
  ...input,
  id: "aaa-123",
  visibility: "private",
  status: "ready",
  url: null,
  created_at: "2026-01-01T00:00:00Z",
};
const ticket = {
  file: { ...file, status: "pending" },
  upload: {
    method: "PUT",
    url: "https://upload.test/once",
    headers: { "content-type": "image/png" },
    expires_at: "2026-01-01T00:15:00Z",
  },
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup() {
  const cloud = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.headers).toMatchObject({ Authorization: "Bearer " + key });
    if (url === "https://fake.test/v1/storage/uploads") {
      expect(JSON.parse(String(init.body))).toEqual({ ...input, visibility: "private" });
      return Response.json(ticket);
    }
    expect(url).toBe("https://fake.test/v1/storage/files/" + file.id);
    return Response.json(file);
  });
  vi.stubGlobal("fetch", cloud);
  const complete = vi.fn();
  const route = upload({ types: ["image/*"], maxSize: "4MB", visibility: "private" })
    .authorize(async (req) => {
      const userId = req.headers.get("user");
      if (!userId) throw new Error("no session");
      return { userId };
    })
    .onComplete(complete);
  const handler = createUploadHandler({ avatar: route, cover: route }, options);
  function post(data: object, user = "alex") {
    return handler.POST(
      new Request("https://app.test/api/upload", {
        method: "POST",
        headers: { user, "content-type": "application/json" },
        body: JSON.stringify({ route: "avatar", ...data }),
      }),
    );
  }
  const start = async () =>
    (await (await post({ action: "start", files: [input] })).json()).uploads[0].token as string;
  return { cloud, complete, post, start };
}
describe("upload handler", () => {
  it("checks identity and validates every limit before issuing tickets", async () => {
    const { cloud, post } = setup();
    expect((await post({ action: "start", files: [input] }, "")).status).toBe(403);
    for (const [files, status] of [
      [[], 400],
      [[input, input], 400],
      [[{ ...input, size_bytes: 4_000_001 }], 413],
      [[{ ...input, size_bytes: -1 }], 400],
      [[{ ...input, content_type: "text/plain" }], 415],
    ] as const)
      expect((await post({ action: "start", files })).status).toBe(status);
    expect(cloud).not.toHaveBeenCalled();
    expect(() => upload({ types: ["*/*"], maxSize: "91MB" })).toThrow();
  });
  it("rejects altered, cross-route, cross-user and expired state before Cloud lookup", async () => {
    vi.useFakeTimers();
    const { cloud, start, post, complete } = setup();
    const token = await start();
    const finish = { action: "finish", token };
    expect((await post({ ...finish, token: "x" + token })).status).toBe(403);
    expect((await post({ ...finish, route: "cover" })).status).toBe(403);
    expect((await post(finish, "sam")).status).toBe(403);
    vi.advanceTimersByTime(21 * 60_000);
    expect((await post(finish)).status).toBe(403);
    expect(cloud).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
  });
  it("only completes the original ready file with authenticated context", async () => {
    const { cloud, start, post, complete } = setup();
    const finish = {
      action: "finish",
      token: await start(),
      fileId: "another",
      context: { userId: "sam" },
    };
    for (const wrong of [ticket.file, { ...file, id: "another" }]) {
      cloud.mockResolvedValueOnce(Response.json(wrong));
      expect((await post(finish)).status).toBe(409);
      expect(complete).not.toHaveBeenCalled();
    }
    expect((await post(finish)).status).toBe(200);
    expect(complete).toHaveBeenCalledWith({ file, context: { userId: "alex" } });
  });
});
it("preserves Cloud codes and status while redacting credentials", async () => {
  const storage = createStorage(options);
  for (const [code, status] of Object.entries({
    invalid_storage_key: 401,
    storage_blocked: 403,
    not_found: 404,
    storage_full: 409,
    invalid_upload: 400,
    file_too_large: 413,
    file_type_not_allowed: 415,
    rate_limited: 429,
    storage_unavailable: 503,
    new_error: 500,
  })) {
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: { code, message: "Rejected " + key } }, { status }),
    );
    const result = storage.getFile(file.id);
    await expect(result).rejects.toBeInstanceOf(StorageError);
    await expect(result).rejects.toMatchObject({
      status,
      code: code === "new_error" ? "unknown" : code,
      rawCode: code,
      message: "Rejected [redacted]",
    });
  }
});
it("uploads raw bytes with progress and skips finish after a failed PUT", async () => {
  const browserFile = new File(["data"], input.name, { type: input.content_type });
  const post = vi.fn(async (_url: string, init: RequestInit) =>
    Response.json(
      JSON.parse(String(init.body)).action === "start"
        ? { uploads: [{ upload: ticket.upload, token: "state" }] }
        : { file },
    ),
  );
  vi.stubGlobal("fetch", post);
  let status = 201;
  const headers = vi.fn();
  const open = vi.fn();
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      upload = { onprogress: (_event: { loaded: number }) => {} };
      open = open;
      setRequestHeader = headers;
      status = status;
      onload = () => {};
      send(data: File) {
        expect(data).toBe(browserFile);
        this.upload.onprogress({ loaded: 2 });
        this.onload();
      }
    },
  );
  const onProgress = vi.fn();
  const run = () => uploadFiles([browserFile], { route: "avatar", onProgress });
  await expect(run()).resolves.toEqual([file]);
  expect(open).toHaveBeenCalledWith("PUT", ticket.upload.url);
  expect(headers.mock.calls).toEqual([["content-type", "image/png"]]);
  expect(onProgress.mock.calls).toEqual([[50], [100]]);
  status = 409;
  await expect(run()).rejects.toThrow("409");
  expect(post).toHaveBeenCalledTimes(3);
});

it("requests private links with an explicit lifetime and handles empty delete responses", async () => {
  expect(() => createStorage({ key: "" })).toThrow("KINGSCODE_STORAGE_KEY");
  const storage = createStorage(options);
  const link = { url: "https://download.test/temporary", expires_at: "2026-01-01T00:05:00Z" };
  const cloud = vi
    .fn()
    .mockResolvedValueOnce(Response.json(link))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", cloud);
  await expect(storage.getFileUrl(file.id, 300)).resolves.toEqual(link);
  await expect(storage.deleteFile(file.id)).resolves.toBeUndefined();
  expect(cloud).toHaveBeenNthCalledWith(
    1,
    "https://fake.test/v1/storage/files/aaa-123/url",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ expires_in_seconds: 300 }) }),
  );
  expect(cloud).toHaveBeenNthCalledWith(
    2,
    "https://fake.test/v1/storage/files/aaa-123",
    expect.objectContaining({ method: "DELETE" }),
  );
});
