import { saveTextFileNative } from "../bridge/tauriNative";

/**
 * Saves text to a file the user picks. Some desktop webviews ignore blob `<a download>`, so the
 * desktop app uses its native save dialog. Resolves to `false` when the user cancelled it.
 */
export async function saveTextFile(
  filename: string,
  contents: string,
  type: string,
): Promise<boolean> {
  const saved = await saveTextFileNative(filename, contents);
  if (saved !== null) return saved;
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  // Delay revocation so browsers can open the download stream.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return true;
}
