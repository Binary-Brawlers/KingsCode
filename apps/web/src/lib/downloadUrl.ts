/**
 * Downloads a file from a KingsCode host. The desktop app's page has another origin than the host,
 * so a plain link counts as leaving the page there, which is not allowed, and saves nothing.
 */
export async function downloadUrl(url: string, filename: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blobUrl = URL.createObjectURL(await response.blob());
  // Delay revocation so browsers can open the download stream.
  setTimeout(() => URL.revokeObjectURL(blobUrl), 30_000);
  const anchor = document.createElement("a");
  anchor.href = blobUrl;
  anchor.download = filename;
  anchor.click();
}
