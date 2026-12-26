import * as Schema from "effect/Schema";
import { useLocalStorage } from "~/hooks/useLocalStorage";

export function usePredictiveEcho() {
  return useLocalStorage("kingscode:remote-terminal-predictive-echo", false, Schema.Boolean);
}
