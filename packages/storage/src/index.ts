if (typeof window !== "undefined") {
  throw new Error(
    "KingsCode Storage requires a server. Use @kingscode/storage/react in the browser.",
  );
}

export type Visibility = "public" | "private";
export interface UploadInput {
  name: string;
  content_type: string;
  size_bytes: number;
  visibility: Visibility;
}
export interface StorageFile extends UploadInput {
  id: string;
  status: "pending" | "ready";
  url: string | null;
  created_at: string;
}
export interface UploadTicket {
  file: StorageFile;
  upload: { url: string; method: "PUT"; headers: Record<string, string>; expires_at: string };
}
export interface StorageOptions {
  key?: string;
  baseUrl?: string;
}

const statuses = {
  invalid_storage_key: 401,
  storage_blocked: 403,
  not_found: 404,
  storage_full: 409,
  invalid_upload: 400,
  file_too_large: 413,
  file_type_not_allowed: 415,
  rate_limited: 429,
  storage_unavailable: 503,
} as const;
export type StorageErrorCode = keyof typeof statuses | "unknown";

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  constructor(
    readonly rawCode: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "StorageError";
    this.code = Object.hasOwn(statuses, rawCode) ? (rawCode as StorageErrorCode) : "unknown";
  }
}

export function createStorage(options: StorageOptions = {}) {
  const key = options.key ?? process.env.KINGSCODE_STORAGE_KEY;
  if (!key || !/^kcst_[a-f0-9]{64}$/i.test(key))
    throw new Error("Set a valid KINGSCODE_STORAGE_KEY on the server.");
  const base = (options.baseUrl ?? "https://cloud.kingscode.dev").replace(/\/$/, "");
  // Every request carries the key, so only a server on this machine may be reached without TLS.
  const { protocol, hostname } = new URL(base);
  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (protocol !== "https:" && !(protocol === "http:" && isLoopback))
    throw new Error("The storage baseUrl must use https.");
  async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    const response = await fetch(base + "/v1/storage/" + path, {
      method,
      redirect: "error",
      cache: "no-store",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 204) return undefined as T;
    const data = await response.text().then((text) => {
      try {
        return JSON.parse(text, (_name, value) =>
          typeof value === "string" ? value.replaceAll(key!, "[redacted]") : value,
        );
      } catch {
        return null;
      }
    });
    if (data === null)
      throw new StorageError("unknown", "Invalid response from KingsCode Cloud", response.status);
    if (!response.ok) {
      const error = data?.error;
      throw new StorageError(
        typeof error?.code === "string" ? error.code : "unknown",
        typeof error?.message === "string" ? error.message : "Storage request failed",
        response.status,
      );
    }
    return data;
  }
  const filePath = (id: string) => {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error("Invalid file ID");
    return "files/" + id;
  };
  return {
    createUpload: (input: UploadInput) => request<UploadTicket>("uploads", "POST", input),
    getFile: (id: string) => request<StorageFile>(filePath(id)),
    deleteFile: (id: string) => request<void>(filePath(id), "DELETE"),
    getFileUrl: (id: string, expiresInSeconds?: number) =>
      request<{ url: string; expires_at: string }>(filePath(id) + "/url", "POST", {
        expires_in_seconds: expiresInSeconds,
      }),
  };
}
