import { getCurrentWindow } from "@tauri-apps/api/window";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@kingscode/contracts";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import {
  useEnvironmentSpeechInput,
  useVoiceTranscriptionDestination,
} from "../../speech/useEnvironmentSpeechInput";
import { VoiceInputSetup } from "../chat/VoiceInputSetup";
import {
  isPetRequest,
  type PetTranscript,
  type PetVoiceAction,
  type PetVoiceState,
} from "./botPet.logic";

/** Bring KingsCode forward from the pet, also when it is minimized. */
export function showMainWindow() {
  const main = getCurrentWindow();
  void main
    .unminimize()
    .then(() => main.show())
    .then(() => main.setFocus())
    .catch(() => undefined);
}

async function microphoneAllowed() {
  try {
    const status = await navigator.permissions.query({ name: "microphone" });
    return status.state === "granted";
  } catch {
    return false;
  }
}

const EMPTY_DRAFT = { text: "", selection: { start: 0, end: 0 } };

/**
 * Records voice notes for the desktop pet. The pet's window runs no app commands, so it only
 * forwards presses. The microphone, consent and transcription stay in the main window.
 */
export function PetVoice({
  channel,
  environmentId,
  projectId,
  projectName,
}: {
  readonly channel: string;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly projectName?: string | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { grantId } = useVoiceTranscriptionDestination();
  const port = useRef<BroadcastChannel | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const speech = useEnvironmentSpeechInput({
    environmentId,
    projectId,
    projectName,
    ownerKey: "desktop-pet:" + channel,
    offerSetup: false,
    readDraft: () => EMPTY_DRAFT,
    commitDraft: (text) => {
      const words = text.trim();
      if (words)
        port.current?.postMessage({ type: "transcript", text: words } satisfies PetTranscript);
    },
  });
  const { phase } = speech.state;
  const setupOpen = speech.setup.open;
  // Choosing and downloading a model needs more room than the pet has.
  useEffect(() => {
    if (setupOpen) showMainWindow();
  }, [setupOpen]);

  const run = useEffectEvent(async (action: PetVoiceAction) => {
    setUnavailable(false);
    if (action === "stop") return speech.stop();
    if (action === "cancel") return speech.cancel();
    if (!grantId) {
      // Nobody has chosen yet where recordings may be transcribed.
      void navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
      return showMainWindow();
    }
    if (!speech.available) return setUnavailable(true);
    // The system asks for the microphone in this window, so it has to be in view.
    if (!(await microphoneAllowed())) showMainWindow();
    await speech.start();
  });

  const error = unavailable ? gt("Voice input isn't available right now.") : speech.state.error;
  const state: PetVoiceState = {
    type: "voice",
    phase:
      unavailable || phase === "error"
        ? "error"
        : phase === "preparing"
          ? "starting"
          : phase === "post-processing"
            ? "transcribing"
            : phase,
    level: speech.level,
    error,
  };
  const current = useEffectEvent(() => state);
  useEffect(() => {
    const voice = new BroadcastChannel(channel);
    port.current = voice;
    voice.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!isPetRequest(data)) return;
      if (data.type === "voice") void run(data.action);
      else if (data.type === "ready") voice.postMessage(current());
    };
    return () => {
      port.current = null;
      voice.close();
    };
  }, [channel]);
  useEffect(() => {
    port.current?.postMessage(current());
  }, [state.phase, state.level, state.error]);

  return (
    <VoiceInputSetup
      environmentId={speech.transcriptionEnvironmentId}
      open={setupOpen}
      step={speech.setup.step}
      status={speech.status}
      model={speech.setup.model}
      language={speech.setup.language}
      downloading={speech.setup.downloading}
      error={speech.setup.error}
      onOpenChange={speech.setup.setOpen}
      onRetryCatalog={speech.setup.retryCatalog}
      onDownload={() => void speech.setup.download()}
      onCancelDownload={() => void speech.setup.cancelDownload()}
      onStartRecording={() => void speech.setup.startRecording()}
    />
  );
}
