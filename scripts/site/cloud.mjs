// Publishes the built website to KingsCode Cloud, with an API token that has the `read` and
// `deploy` scopes.

const ORIGIN = "https://cloud.kingscode.dev";
// The site is free to host. Cloud refuses a call that would cost more than this.
const MAX_CHARGE_MICROS = 0;

/** Calls one KingsCode Cloud tool and returns its answer. */
export async function callCloud(token, tool, args, { fetch = globalThis.fetch } = {}) {
  const response = await fetch(`${ORIGIN}/v1/mcp`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: tool,
        arguments: args,
        _meta: { "kingscode.cloud/maxChargeMicros": MAX_CHARGE_MICROS },
      },
    }),
  });
  const text = await response.text();
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    throw new Error(`${tool}: KingsCode Cloud sent an unreadable answer (HTTP ${response.status}).`);
  }
  const content = message.result?.content?.find(({ type }) => type === "text")?.text;
  if (!response.ok || message.error || message.result?.isError) {
    const reason = message.error?.message ?? content ?? "no reason given";
    throw new Error(`${tool}: ${reason} (HTTP ${response.status})`);
  }
  if (message.result?.structuredContent) return message.result.structuredContent;
  try {
    return JSON.parse(content);
  } catch {
    throw new Error(`${tool}: KingsCode Cloud sent no result.`);
  }
}

/** Uploads `zip` and makes it the new version of the static site `appId`. */
export async function deploySite({ token, appId, zip, fetch = globalThis.fetch, log = () => {} }) {
  const call = (tool, args) => callCloud(token, tool, args, { fetch });

  const slot = await call("create_zip_upload", { filename: "site.zip" });
  if (!slot.upload_url?.startsWith("https://") || !slot.zip_url) {
    throw new Error("KingsCode Cloud sent no secure place to upload the site to.");
  }
  // The address is its own permission, so the token stays out of this request and the address
  // stays out of errors and logs.
  const upload = await fetch(slot.upload_url, {
    method: "PUT",
    headers: { "content-type": "application/zip" },
    body: zip,
    signal: AbortSignal.timeout(300_000),
  }).catch(() => {
    throw new Error("Uploading the site failed.");
  });
  if (!upload.ok) throw new Error(`Uploading the site failed (HTTP ${upload.status}).`);
  log("Uploaded the site.");

  const started = await call("update_app", {
    app_id: appId,
    payload: { repo_url: slot.zip_url, is_static: true, publish_directory: "." },
  });
  const deploymentId = started.deployment_id;
  if (!deploymentId) throw new Error("KingsCode Cloud started no deployment.");
  log(`Deployment ${deploymentId} started.`);

  for (let attempt = 0; attempt < 12; attempt++) {
    const answer = await call("watch_deployment", {
      deployment_id: deploymentId,
      timeout_ms: 50_000,
    });
    const status = (answer.deployment ?? answer).status;
    if (status === "DEPLOYED") return deploymentId;
    if (status === "FAILED" || status === "CANCELLED") {
      throw new Error(`Deployment ${deploymentId} ended as ${status}.`);
    }
  }
  throw new Error(`Deployment ${deploymentId} did not finish in time.`);
}
