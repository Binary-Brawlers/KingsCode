"use client";
import { useRef, useState } from "react";
import type { StorageFile, UploadTicket } from "./index.js";

interface Options {
  route: string;
  endpoint?: string;
  onProgress?: (percent: number) => void;
  onComplete?: (files: StorageFile[]) => void;
  onError?: (error: Error) => void;
}

function put(file: File, upload: UploadTicket["upload"], progress: (bytes: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", upload.url);
    for (const [key, value] of Object.entries(upload.headers)) {
      if (key.toLowerCase() === "authorization") throw new Error("Unexpected upload credentials");
      xhr.setRequestHeader(key, value);
    }
    xhr.upload.onprogress = (event) => progress(event.loaded);
    xhr.onerror = xhr.onabort = () => reject(new Error("Upload interrupted"));
    xhr.onload = () =>
      xhr.status === 201 ? resolve() : reject(new Error("Upload failed (" + xhr.status + ")"));
    xhr.send(file);
  });
}

export async function uploadFiles(
  files: File[],
  { route, endpoint = "/api/upload", onProgress }: Options,
): Promise<StorageFile[]> {
  async function post(payload: object) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ route, ...payload }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message ?? "Upload request failed");
    return result;
  }
  const { uploads } = await post({
    action: "start",
    files: files.map((file) => ({
      name: file.name,
      // Browsers leave the type empty when they do not know it.
      content_type: file.type || "application/octet-stream",
      size_bytes: file.size,
    })),
  });
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const results: StorageFile[] = [];
  let sent = 0;
  for (const [index, file] of files.entries()) {
    const { upload, token } = uploads[index];
    await put(file, upload, (bytes) => onProgress?.(Math.floor((100 * (sent + bytes)) / total)));
    sent += file.size;
    results.push((await post({ action: "finish", token })).file);
  }
  onProgress?.(100);
  return results;
}

export function useUpload(options: Options) {
  const [progress, setProgress] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  // Uploads can overlap, so the first to end must not report the rest as done.
  const active = useRef(0);
  async function startUpload(files: File[]) {
    active.current += 1;
    setUploading(true);
    setError(null);
    setProgress(0);
    try {
      const result = await uploadFiles(files, {
        ...options,
        onProgress: (value) => {
          setProgress(value);
          options.onProgress?.(value);
        },
      });
      options.onComplete?.(result);
      return result;
    } catch (reason) {
      const problem = reason instanceof Error ? reason : new Error("Upload failed");
      setError(problem);
      options.onError?.(problem);
      throw problem;
    } finally {
      active.current -= 1;
      if (active.current === 0) setUploading(false);
    }
  }
  return { progress, uploading, error, startUpload };
}

export function UploadButton(props: Options & { multiple?: boolean; accept?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const { startUpload, uploading, progress, error } = useUpload(props);
  return (
    <>
      <input
        hidden
        type="file"
        ref={input}
        multiple={props.multiple}
        accept={props.accept}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) void startUpload(files).catch(() => {});
        }}
      />
      <button type="button" disabled={uploading} onClick={() => input.current?.click()}>
        {uploading ? "Uploading " + progress + "%" : "Upload"}
      </button>
      {error && <span role="alert">{error.message}</span>}
    </>
  );
}
