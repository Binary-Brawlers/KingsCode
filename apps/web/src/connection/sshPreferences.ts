// Compression applies when OpenSSH creates a new control master. Leaving the
// option absent preserves the user's per-host ssh_config on this device.
const key = "kingscode:ssh-compression";
let sessionPreference: boolean | undefined;

export function getSshCompression(): boolean {
  if (sessionPreference !== undefined) return sessionPreference;
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function setSshCompression(enabled: boolean): void {
  try {
    if (enabled) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
    sessionPreference = undefined;
  } catch {
    sessionPreference = enabled;
  }
}
