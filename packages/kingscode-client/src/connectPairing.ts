/** Asks the computers on a Connect account for this device's key. The counterpart of the daemon's
 * `connect/pairing.rs`, which explains why a person has to compare the codes. */
import type { ConnectLink } from "@kingscode/contracts/connect";
import { x25519 } from "@noble/curves/ed25519";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { base64urlnopad as b64 } from "@scure/base";
import { connectCipher } from "./connectCipher.ts";

export interface ConnectJoinMachine {
  readonly environmentId: string;
  readonly label: string;
  readonly publicKey: string;
  readonly online: boolean;
}

/** A Connect account this device may ask to join, and the token it registered to ask with. */
export interface ConnectJoin {
  readonly origin: string;
  readonly account: string;
  readonly token: string;
  readonly label: string;
  readonly machines: readonly ConnectJoinMachine[];
}

export interface ConnectRequest {
  readonly environmentId: string;
  readonly label: string;
  /** `waiting` shows a code; `accepted` still needs the user to say that the codes matched. */
  readonly progress: "offline" | "connecting" | "waiting" | "accepted" | "declined" | "failed";
  readonly code: string | null;
}

const HANDSHAKE_MS = 15_000;
const KEEPALIVE_MS = 25_000;
/** One connection each. Any one computer is enough. */
const MAX_MACHINES = 8;
const HEX_64 = /^[0-9a-f]{64}$/;

const digest = (text: string) => bytesToHex(sha256(utf8ToBytes(text)));

/** The code to compare and the key for the reply, from everything both sides sent. */
export function agreeConnectPairing(
  privateKey: Uint8Array,
  hostPublic: string,
  hello: string,
  context: string,
): { code: string; key: string } {
  const shared = bytesToHex(x25519.getSharedSecret(privateKey, b64.decode(hostPublic)));
  const transcript = digest(`kc-pair-v1\n${context}\n${digest(hello)}\n${hostPublic}\n${hello}`);
  const digits = String(Number.parseInt(transcript.slice(0, 12), 16) % 100_000_000).padStart(
    8,
    "0",
  );
  return {
    code: digits.slice(0, 4) + " " + digits.slice(4),
    key: bytesToHex(hmac(sha256, utf8ToBytes(shared), utf8ToBytes(`kc-pair-key-v1:${transcript}`))),
  };
}

function ask(
  join: ConnectJoin,
  machine: ConnectJoinMachine,
  random: (size: number) => Uint8Array,
  update: (change: Pick<ConnectRequest, "progress"> & { code?: string; key?: string }) => void,
): () => void {
  const privateKey = random(32);
  const hello = JSON.stringify({
    kind: "device",
    label: join.label,
    public: b64.encode(x25519.getPublicKey(privateKey)),
  });
  const socket = new WebSocket(
    `${join.origin.replace(/^https:/, "wss:")}/v1/${join.account}/join/${machine.environmentId}`,
  );
  let step: "ready" | "key" | "answer" | "closed" = "ready";
  let reader: ReturnType<typeof connectCipher> | undefined;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    step = "closed";
    clearTimeout(timer);
    clearInterval(keepalive);
    socket.close();
  };
  const finish = (change: Parameters<typeof update>[0]) => {
    if (step === "closed") return;
    stop();
    update(change);
  };
  const timer = setTimeout(() => finish({ progress: "failed" }), HANDSHAKE_MS);
  socket.onopen = () => socket.send(JSON.stringify({ token: join.token }));
  socket.onerror = socket.onclose = () => finish({ progress: "failed" });
  socket.onmessage = ({ data }) => {
    try {
      if (step === "ready") {
        if (data !== "ready") throw Error("Unexpected reply");
        step = "key";
        socket.send("pair:" + digest(hello));
      } else if (step === "key") {
        const context = `${machine.environmentId}:${machine.publicKey}:${digest(join.token)}`;
        const { code, key } = agreeConnectPairing(privateKey, data, hello, context);
        reader = connectCipher(key, "kc-pair-v1:out");
        step = "answer";
        clearTimeout(timer);
        socket.send(hello);
        // Proxies drop connections that stay silent while someone walks to the computer.
        keepalive = setInterval(() => socket.send("ping"), KEEPALIVE_MS);
        update({ progress: "waiting", code });
      } else if (step === "answer") {
        const answer = reader?.read(data);
        if (!answer) throw Error("Unexpected reply");
        socket.send("done");
        if (answer.declined) finish({ progress: "declined" });
        else if (typeof answer.key === "string" && HEX_64.test(answer.key)) {
          finish({ progress: "accepted", key: answer.key });
        } else throw Error("Unexpected reply");
      }
    } catch {
      finish({ progress: "failed" });
    }
  };
  return stop;
}

/** Shows a code for every computer that is on, and waits until one of them accepts. */
export function requestConnectKey(
  join: ConnectJoin,
  random: (size: number) => Uint8Array,
  onChange: (requests: readonly ConnectRequest[]) => void,
) {
  const keys = new Map<string, string>();
  const online = join.machines.filter((machine) => machine.online).slice(0, MAX_MACHINES);
  let requests: readonly ConnectRequest[] = join.machines.map((machine) => ({
    environmentId: machine.environmentId,
    label: machine.label,
    progress: online.includes(machine) ? "connecting" : "offline",
    code: null,
  }));
  const stops = online.map((machine) =>
    ask(join, machine, random, ({ key, ...change }) => {
      if (key) keys.set(machine.environmentId, key);
      requests = requests.map((request) =>
        request.environmentId === machine.environmentId ? { ...request, ...change } : request,
      );
      onChange(requests);
    }),
  );
  onChange(requests);
  return {
    /** Call only after the user said that this computer showed the same code. */
    confirm(environmentId: string): ConnectLink {
      const key = keys.get(environmentId);
      if (!key) throw Error("That computer has not accepted this device");
      for (const stop of stops) stop();
      return { origin: join.origin, account: join.account, token: join.token, key };
    },
    cancel() {
      keys.clear();
      for (const stop of stops) stop();
    },
  };
}
