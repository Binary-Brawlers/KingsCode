import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../../bridge/tauriNative";
import { toastManager } from "../ui/toast";

let popup: Window | null = null;
let latest = 0;

/** Reserve a browser popup during the user gesture. Native windows can wait for admission. */
export function prepareKnightWindow(show: ((id: string) => void) | undefined) {
  const ticket = ++latest;
  const desktop = isTauriRuntime();
  const opened = !desktop && (!popup || popup.closed);
  if (opened)
    popup = window.open(
      "/?knightWindow=1",
      "KingsCodeKnights",
      "popup,width=600,height=390,resizable=yes",
    );
  return async (members: readonly [string, string][]) => {
    if (ticket !== latest) return;
    if (!members.length) {
      if (opened) popup?.close();
      return;
    }
    try {
      if (desktop) await invoke("open_bot_companion", { monitorIndex: null });
      else if (!popup || popup.closed)
        throw new Error("Allow popups to float Knights, then choose Open window.");
      else popup.focus();
      if (ticket === latest) show?.("team:" + JSON.stringify(members));
    } catch (error) {
      toastManager.add({ type: "error", title: String(error) });
    }
  };
}
