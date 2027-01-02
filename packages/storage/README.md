# @kingscode/storage

KingsCode Cloud Storage is available. This package is **not on npm yet**; until then, use the [REST API](#rest-from-python). It is for Node.js 22+ apps, and React 18+ is optional.

Create a store on KingsCode Cloud and connect it to your server app. The connection sets `KINGSCODE_STORAGE_KEY`. Keep it on the server. Never paste it in chat, expose it in a public environment variable, or send it to the browser. A static site needs a separate server to accept visitor uploads.

## Next.js

Install with `npm install @kingscode/storage` once available. In `app/api/upload/route.ts`, use your own session and database helpers.

```ts
import { createUploadHandler, upload } from "@kingscode/storage/server";
import { requireUser, saveAvatar } from "@/app/account";

export const runtime = "nodejs";
export const { GET, POST } = createUploadHandler({
  avatar: upload({ types: ["image/*"], maxSize: "4MB" })
    .authorize(async (req) => ({ userId: await requireUser(req) }))
    .onComplete(async ({ file, context }) => {
      if (file.url) await saveAvatar(context.userId, file.url);
    }),
});
```

In a client component, import only the React entry.

```tsx
"use client";
import { useState } from "react";
import { UploadButton } from "@kingscode/storage/react";

export function Avatar() {
  const [url, setUrl] = useState<string | null>(null);
  return (
    <>
      <UploadButton
        route="avatar"
        accept="image/*"
        onComplete={([file]) => setUrl(file?.url ?? null)}
      />
      {url && <img src={url} alt="Avatar" />}
    </>
  );
}
```

For custom UI, `useUpload({ route: "avatar" })` returns `startUpload(files: File[])`, `uploading`, `progress` (0–100), and `error`. The promise resolves to the confirmed files or rejects on failure. Both APIs accept `endpoint` (default `/api/upload`), `onProgress`, `onComplete` and `onError`.

## Upload rules

- The handler validates the entire batch before issuing upload URLs. Set `maxCount` (default 1 per request) and use `multiple` on the button for batches. Sizes are bytes or decimal MB, up to 90 MB. MIME types describe client declarations. Inspect untrusted content before using it. Apply session checks and rate limits in your app.
- Authorization runs at start and finish. Throw or return null to deny access. Return a small, stable JSON object including the authenticated user ID. The same JSON must be produced both times. Use `.allowAnonymous()` in place of `.authorize(...)` only for intentionally open routes. Anyone with an anonymous finish token can use it.
- The browser uploads bytes directly with a single-use PUT URL valid for 15 minutes. The handler encrypts and authenticates the file ID, route and context in a finish token valid for 20 minutes. It checks the file is ready with KingsCode Cloud before calling your callback.
- **Make onComplete safe to repeat.** Retries can run it multiple times. Upsert by file ID or use a unique constraint for side effects. Files finish individually and a later failure can leave earlier files saved.
- **Keep batches short.** Every file in a batch gets its upload URL and finish token when the batch starts, and files upload one after another. A file whose turn comes after its URL or token expired fails. Upload large files in separate calls.

## Plain Node

Mount the adapter before consuming the request body. This example uses the application's own session and persistence helpers.

```ts
import { createServer } from "node:http";
import { createUploadHandler, nodeHandler, upload } from "@kingscode/storage/server";
import { requireUser, saveReceipt } from "./account.js";

const handle = nodeHandler(
  createUploadHandler({
    receipt: upload({ types: ["application/pdf"], maxSize: "8MB", visibility: "private" })
      .authorize(async (req) => ({ userId: await requireUser(req) }))
      .onComplete(({ file, context }) => saveReceipt(context.userId, file.id)),
  }),
);
createServer((req, res) => {
  if (req.url === "/api/upload") return handle(req, res);
  res.writeHead(404).end();
}).listen(3000);
```

Inside `authorize`, `req.url` starts with `http://localhost`, because Node does not know the public address. If you compare it with the `Origin` header, pass your own: `nodeHandler(handler, { origin: "https://app.example.com" })`.

## Private files and errors

Public files have a URL when ready. Private files always have `url: null`. Save the ID and check the requesting user's access before issuing a temporary link. Anyone who has that link can read the file until it expires. Choose 60–604800 seconds (default 3600).

```ts
import { createStorage, StorageError } from "@kingscode/storage";

const storage = createStorage();
export async function receiptLink(authorizedFileId: string) {
  try {
    return await storage.getFileUrl(authorizedFileId, 300);
  } catch (err) {
    if (err instanceof StorageError && err.code === "not_found") return null;
    throw err;
  }
}
```

The server client also exposes `createUpload(input)`, `getFile(id)` and `deleteFile(id)`. A deleted file stays deleted on retry. Cloud errors have a typed `code`, HTTP `status` and `message`. New codes map to `"unknown"` with the original in `rawCode`. For example, handle `storage_full` by asking the store owner to free space and back off on `rate_limited`.

## REST from Python

This server-side example uses `requests`. Send the bearer credential only to the storage API. Use the upload headers exactly as returned for the raw PUT.

```python
import os, pathlib, requests

base = "https://cloud.kingscode.dev/v1/storage"
auth = {"Authorization": "Bearer " + os.environ["KINGSCODE_STORAGE_KEY"]}
data = pathlib.Path("avatar.png").read_bytes()
start = requests.post(base + "/uploads", headers=auth, json={
    "name": "avatar.png", "content_type": "image/png",
    "size_bytes": len(data), "visibility": "public",
})
start.raise_for_status()
ticket = start.json()
put = ticket["upload"]
requests.put(put["url"], headers=put["headers"], data=data).raise_for_status()
check = requests.get(base + "/files/" + ticket["file"]["id"], headers=auth)
check.raise_for_status()
if check.json()["status"] == "ready":
    print(check.json()["url"])
```
