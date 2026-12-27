import { useAtomValue } from "@effect/atom-react";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";

import { isTauriRuntime } from "../../bridge/tauriNative";
import { useClientSettings } from "../../hooks/useSettings";
import { discordPresenceSummaryAtom } from "../../state/discordPresence";

const IDLE_VISIBLE_MS = 5 * 60_000;

interface PresenceActivity {
  readonly details: string;
  readonly state: string | null;
  readonly startedAtMs: number | null;
}

function setPresence(activity: PresenceActivity | null) {
  void invoke("set_discord_presence", { activity }).catch(() => undefined);
}

function DiscordPresencePublisher() {
  const summary = useAtomValue(discordPresenceSummaryAtom);
  const workStartedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (summary !== null) {
      workStartedAtRef.current ??= Date.now();
      setPresence({ ...summary, startedAtMs: workStartedAtRef.current });
      return;
    }
    workStartedAtRef.current = null;
    setPresence({ details: "Idle", state: null, startedAtMs: null });
    const timer = setTimeout(() => setPresence(null), IDLE_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [summary]);

  // Turning the setting off unmounts this.
  useEffect(() => () => setPresence(null), []);
  return null;
}

/** Shows the running agents on the user's Discord profile while the setting is on. */
export function DiscordPresenceCoordinator() {
  const enabled = useClientSettings((settings) => settings.discordPresenceEnabled);
  return enabled && isTauriRuntime() ? <DiscordPresencePublisher /> : null;
}
