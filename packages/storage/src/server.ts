import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import {
  createStorage,
  StorageError,
  type StorageFile,
  type StorageOptions,
  type Visibility,
  type UploadInput,
} from "./index.js";

interface Limits {
  types: readonly string[];
  maxSize: number | `${number}MB`;
  maxCount?: number;
  visibility?: Visibility;
}
interface Route {
  limits: Limits & { maxCount: number; maxSize: number };
  authorize: (req: Request) => unknown;
  complete: (file: StorageFile, context: unknown) => Promise<void>;
}
export function upload(limits: Limits) {
  const size =
    typeof limits.maxSize === "number"
      ? limits.maxSize
      : Number(limits.maxSize.replace(/MB$/, "")) * 1_000_000;
  const count = limits.maxCount ?? 1;
  if (
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 90_000_000 ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    !limits.types.length
  )
    throw new Error("Invalid storage route limits");
  function authorize<C>(check: (req: Request) => C | Promise<C>) {
    return {
      onComplete(
        callback: (result: { file: StorageFile; context: NonNullable<C> }) => unknown,
      ): Route {
        return {
          limits: { ...limits, maxSize: size, maxCount: count },
          authorize: check,
          async complete(file, context) {
            await callback({ file, context: context as NonNullable<C> });
          },
        };
      },
    };
  }
  return { authorize, allowAnonymous: () => authorize(() => ({})) };
}

interface State {
  id: string;
  route: string;
  context: unknown;
  expires: number;
}
function tokens(secret: string) {
  const key = createHmac("sha256", secret).update("KingsCode upload finish v1").digest();
  return {
    seal(state: State) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
    },
    open(token: string): State | null {
      try {
        const bytes = Buffer.from(token, "base64url");
        if (bytes.toString("base64url") !== token) return null;
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        // final verifies the authentication tag before any plaintext is used.
        const data = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
        return JSON.parse(data.toString());
      } catch {
        return null;
      }
    },
  };
}
function failure(status: number, code: string) {
  return Response.json({ error: { code, message: code.replaceAll("_", " ") } }, { status });
}
async function readBody(req: Request) {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" || !req.body)
    return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 65536) {
      void reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export function createUploadHandler(routes: Record<string, Route>, options: StorageOptions = {}) {
  const key = options.key ?? process.env.KINGSCODE_STORAGE_KEY;
  const storage = createStorage({ ...options, key });
  const state = tokens(key!);
  async function GET() {
    return Response.json(
      Object.fromEntries(Object.entries(routes).map(([name, r]) => [name, r.limits])),
    );
  }
  async function POST(req: Request) {
    const body = await readBody(req).catch(() => null);
    const name = body?.route;
    if (typeof name !== "string" || !Object.hasOwn(routes, name))
      return failure(400, "invalid_upload");
    const route = routes[name]!;
    let context;
    try {
      context = await route.authorize(req);
    } catch {
      return failure(403, "forbidden");
    }
    if (context == null || context === false) return failure(403, "forbidden");
    try {
      if (body.action === "finish") {
        const saved = typeof body.token === "string" ? state.open(body.token) : null;
        if (
          !saved ||
          saved.expires <= Date.now() ||
          saved.route !== name ||
          JSON.stringify(saved.context) !== JSON.stringify(context)
        )
          return failure(403, "invalid_token");
        const file = await storage.getFile(saved.id);
        if (file.id !== saved.id || file.status !== "ready") return failure(409, "file_not_ready");
        await route.complete(file, saved.context);
        return Response.json({ file });
      }
      const { types, maxSize, maxCount, visibility = "public" } = route.limits;
      if (
        body.action !== "start" ||
        !Array.isArray(body.files) ||
        !body.files.length ||
        body.files.length > maxCount
      )
        return failure(400, "invalid_upload");
      const inputs: UploadInput[] = [];
      for (const f of body.files) {
        if (
          typeof f?.name !== "string" ||
          !f.name.trim() ||
          !Number.isSafeInteger(f.size_bytes) ||
          f.size_bytes < 1
        )
          return failure(400, "invalid_upload");
        if (f.size_bytes > maxSize) return failure(413, "file_too_large");
        const mime = f.content_type;
        if (
          typeof mime !== "string" ||
          !/^[-\w.+]+\/[-\w.+]+$/.test(mime) ||
          !types.some(
            (t) =>
              t === mime || t === "*/*" || (t.endsWith("/*") && mime.startsWith(t.slice(0, -1))),
          )
        )
          return failure(415, "file_type_not_allowed");
        inputs.push({ name: f.name, content_type: mime, size_bytes: f.size_bytes, visibility });
      }
      const uploads = [];
      for (const input of inputs) {
        const { upload, file } = await storage.createUpload(input);
        const token = state.seal({
          route: name,
          id: file.id,
          context,
          expires: Date.now() + 20 * 60_000,
        });
        uploads.push({ upload, token });
      }
      return Response.json({ uploads });
    } catch (e) {
      // An unreadable answer keeps its status, which may be a success.
      if (e instanceof StorageError) return failure(e.status >= 400 ? e.status : 502, e.code);
      return failure(500, "upload_failed");
    }
  }
  return { GET, POST };
}

/**
 * Adapts the handler to `node:http`. Set `origin` to the app's public origin when `authorize`
 * reads `req.url`: Node only knows the path, and the Host header is up to the client.
 */
export function nodeHandler(
  handler: ReturnType<typeof createUploadHandler>,
  { origin = "http://localhost" }: { origin?: string } = {},
) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const init: RequestInit & { duplex: "half" } = { method: "POST", headers, duplex: "half" };
      const result =
        req.method === "GET"
          ? await handler.GET()
          : req.method === "POST"
            ? await handler.POST(
                new Request(new URL(req.url ?? "/", origin), {
                  ...init,
                  body: Readable.toWeb(req) as ReadableStream,
                }),
              )
            : failure(405, "method_not_allowed");
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(await result.text());
    } catch {
      res.writeHead(500);
      res.end();
    }
  };
}
