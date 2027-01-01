import { describe, expect, it, vi } from "vite-plus/test";
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils";
import { base64urlnopad as b64 } from "@scure/base";
import { connectCipher } from "./connectCipher.ts";
import { clearConnect, connectLinkDeviceId, parseConnectLink, syncConnect } from "./connect.ts";
import { ConnectCloudError, createConnectCloud } from "./connectCloud.ts";
import { requestConnectKey, type ConnectRequest } from "./connectPairing.ts";

const link = {
  origin: "https://relay.test",
  account: "a".repeat(64),
  token: "b".repeat(64),
  key: "c".repeat(64),
};
describe("Connect device transport", () => {
  it("matches the Rust AES-GCM interoperability vectors", () => {
    const context = [
      "kc-connect-v1",
      "env-test",
      "A".repeat(43),
      "22".repeat(32),
      "33".repeat(32),
    ].join(":");
    const inbound = connectCipher("11".repeat(32), context + ":in");
    expect(inbound.read("7BgTsXVwKFAhmwmVhgBccziRr5eKLvvL7Ga7yQ")).toBeUndefined();
    expect(inbound.read("BrqM3oe9jzm_iZ4NnNRJJeTkFnVy")).toEqual({ kind: "info" });
    const frames: string[] = [];
    const outbound = connectCipher("11".repeat(32), context + ":out");
    outbound.send({ pending: true }, (frame) => frames.push(frame));
    outbound.send({ open: true }, (frame) => frames.push(frame));
    expect(frames).toEqual([
      "Kf9ZiB_hq5J9Ty1gXTpUkSpYkVNKRWmEIeFZQ-KBzhQ0",
      "eOrme4IVypCVNwmWI4a-jDCeGlbFq3VN7USF445C",
    ]);
  });
  it("accepts only a bare HTTPS origin with complete link credentials", () => {
    expect(parseConnectLink(JSON.stringify(link))).toEqual(link);
    for (const origin of [
      "http://relay.test",
      "https://user@relay.test",
      "https://relay.test/path",
    ]) {
      expect(() => parseConnectLink(JSON.stringify({ ...link, origin }))).toThrow(
        "Invalid KingsCode Connect link",
      );
    }
  });
  it("rejects reordering, substitution, direction changes and replay across fragment boundaries", () => {
    const frames: string[] = [];
    const value = { text: "🦀".repeat(64000) };
    connectCipher(link.key, "in").send(value, (f) => frames.push(f));
    const reader = connectCipher(link.key, "in");
    expect(frames).toHaveLength(2);
    const [first = "", last = ""] = frames;
    expect(() => connectCipher(link.key, "in").read(last)).toThrow();
    expect(() => connectCipher(link.key, "out").read(first)).toThrow();
    expect(() =>
      connectCipher(link.key, "in").read((first.startsWith("A") ? "B" : "A") + first.slice(1)),
    ).toThrow();
    expect(reader.read(first)).toBeUndefined();
    expect(reader.read(last)).toEqual(value);
    expect(() => reader.read(first)).toThrow();
  });
  it("discovers multiple hosts, verifies direct identity, and carries HTTP and binary WS over relay", async () => {
    const seed = new Uint8Array(32).fill(4);
    const publicKey = b64.encode(ed25519.getPublicKey(seed));
    const bearer = "e".repeat(64);
    const machines = ["mac", "vps", "pending", "asleep", "lan"].map((environmentId) => ({
      environmentId,
      publicKey,
      label: environmentId,
      kind: "server",
      online: environmentId !== "asleep",
    }));
    const requests: unknown[] = [];
    const lanFrames: string[] = [];
    class Broker {
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onclose?: () => void;
      id: string;
      local: boolean;
      reader?: ReturnType<typeof connectCipher>;
      writer?: ReturnType<typeof connectCipher>;
      constructor(url: string) {
        this.local = new URL(url).hostname === "192.168.1.2";
        this.id = this.local ? "lan" : (new URL(url).pathname.split("/").at(-1) ?? "");
        queueMicrotask(() => this.onopen?.());
      }
      close() {
        queueMicrotask(() => this.onclose?.());
      }
      emit(data: string) {
        queueMicrotask(() => this.onmessage?.({ data }));
      }
      send(data: string) {
        if (this.local) lanFrames.push(data);
        if (data === JSON.stringify({ token: link.token })) return this.emit("ready");
        if (!this.reader) {
          const nonce = "d".repeat(64);
          const ctx = ["kc-connect-v1", this.id, publicKey, data.slice(7), nonce].join(":");
          this.reader = connectCipher(link.key, ctx + ":in");
          this.writer = connectCipher(link.key, ctx + ":out");
          return this.emit(nonce);
        }
        if (data === "ack") return;
        this.emit("ack");
        const packet = this.reader.read(data);
        if (!packet) return;
        requests.push(packet);
        const reply = (p: unknown) => this.writer?.send(p, (f) => this.emit(f));
        if (packet.kind === "info")
          reply(
            this.id === "pending"
              ? { pending: true }
              : {
                  bearer,
                  routes: [
                    this.id === "lan" ? "http://192.168.1.2:3773" : "https://" + this.id + ".local",
                  ],
                },
          );
        else if (packet.kind === "http") {
          reply({ status: 200, headers: { "content-type": "text/plain" } });
          reply({ body: "b2s" });
          reply({ end: true });
        } else if (packet.kind === "ws") reply({ open: true });
        else reply(packet);
      }
    }
    vi.stubGlobal("WebSocket", Broker);
    vi.stubGlobal("fetch", async (raw: string) => {
      const url = new URL(raw);
      if (url.origin === link.origin) return Response.json({ machines });
      const nonce = b64.decode(url.searchParams.get("peerChallenge") ?? "");
      const message = concatBytes(
        utf8ToBytes("kingscode-peer-identity-v1\0mac\0mac.local\0"),
        nonce,
      );
      return Response.json({ peerIdentityProof: b64.encode(ed25519.sign(message, seed)) });
    });
    try {
      const result = await syncConnect(link, (n) => crypto.getRandomValues(new Uint8Array(n)));
      expect(result.map((m) => m.route)).toEqual([
        "direct",
        "relay",
        "pending",
        "offline",
        "direct",
      ]);
      const base = result[1]?.httpBaseUrl ?? "";
      const response = await fetch(base + "/api/test", { method: "POST", body: "hello" });
      expect(await response.text()).toBe("ok");
      expect(requests).toContainEqual(
        expect.objectContaining({ method: "POST", body: "aGVsbG8", path: "/api/test" }),
      );
      const lan = await fetch(result[4]?.httpBaseUrl + "/api/test", {
        method: "POST",
        body: new Uint8Array(600000),
        headers: { Authorization: "Bearer " + bearer },
      });
      expect(await lan.text()).toBe("ok");
      expect(lanFrames.length).toBeGreaterThan(8);
      expect(lanFrames.join("")).not.toContain(link.token);
      expect(lanFrames.join("")).not.toContain(bearer);
      const socket = new WebSocket(base.replace("https", "wss") + "/ws");
      const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
        socket.onopen = () => socket.send(new Uint8Array([0, 255, 8]));
        socket.onerror = reject;
        socket.onmessage = (event) => resolve(event.data);
      });
      expect([...new Uint8Array(bytes)]).toEqual([0, 255, 8]);
      socket.close();

      // Skipping localEnvironmentId avoids opening a relay channel to this machine itself.
      const before = requests.length;
      const localSkipped = await syncConnect(
        link,
        (n) => crypto.getRandomValues(new Uint8Array(n)),
        { localEnvironmentId: "mac" },
      );
      expect(localSkipped[0]).toMatchObject({
        environmentId: "mac",
        online: true,
        route: "direct",
      });
      expect(localSkipped[0]?.bearer).toBeUndefined();
      // relay (1) + pending (1) + lan relay+direct probe (2) = 4; mac and offline are skipped.
      expect(requests.length - before).toBe(4);
      expect(connectLinkDeviceId(link)).toBe(bytesToHex(sha256(utf8ToBytes(link.token))));

      clearConnect();
      await expect(fetch(base + "/api/test")).rejects.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Connect Cloud sign-in and pairing", () => {
  it("completes the pairing handshake, verifies codes, and handles declines", async () => {
    const token = "a".repeat(64);
    const deviceId = bytesToHex(sha256(utf8ToBytes(token)));
    const grantedKey = "f".repeat(64);
    const hostPrivate = new Uint8Array(32).fill(7);
    const hostPublic = b64.encode(x25519.getPublicKey(hostPrivate));
    const machinePublicKey = b64.encode(new Uint8Array(32).fill(9));

    const hostSeen: Record<string, { code: string; send: (payload: unknown) => void }> = {};
    const doneFrames: string[] = [];

    class PairingBroker {
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onclose?: () => void;
      envId: string;
      step: "auth" | "commit" | "hello" | "wait" = "auth";
      commitment = "";
      constructor(url: string) {
        this.envId = new URL(url).pathname.split("/").at(-1) ?? "";
        queueMicrotask(() => this.onopen?.());
      }
      close() {
        queueMicrotask(() => this.onclose?.());
      }
      emit(data: string) {
        queueMicrotask(() => this.onmessage?.({ data }));
      }
      send(data: string) {
        if (this.step === "auth") {
          expect(data).toBe(JSON.stringify({ token }));
          this.step = "commit";
          this.emit("ready");
        } else if (this.step === "commit") {
          expect(data.startsWith("pair:")).toBe(true);
          this.commitment = data.slice(5);
          this.step = "hello";
          this.emit(hostPublic);
        } else if (this.step === "hello") {
          expect(bytesToHex(sha256(utf8ToBytes(data)))).toBe(this.commitment);
          const hello = JSON.parse(data) as { kind: string; label: string; public: string };
          expect(hello.kind).toBe("device");
          expect(hello.label).toBe("My Phone");
          const ctx = `${this.envId}:${machinePublicKey}:${deviceId}`;
          // Compute host side exactly as `crates/daemon/src/connect/pairing.rs` does.
          const shared = bytesToHex(x25519.getSharedSecret(hostPrivate, b64.decode(hello.public)));
          const transcript = bytesToHex(
            sha256(
              utf8ToBytes(
                `kc-pair-v1\n${ctx}\n${bytesToHex(sha256(utf8ToBytes(data)))}\n${hostPublic}\n${data}`,
              ),
            ),
          );
          const digits = String(
            Number.parseInt(transcript.slice(0, 12), 16) % 100_000_000,
          ).padStart(8, "0");
          const code = `${digits.slice(0, 4)} ${digits.slice(4)}`;
          const key = bytesToHex(
            hmac(sha256, utf8ToBytes(shared), utf8ToBytes(`kc-pair-key-v1:${transcript}`)),
          );
          const writer = connectCipher(key, "kc-pair-v1:out");
          this.step = "wait";
          hostSeen[this.envId] = {
            code,
            send: (payload) => writer.send(payload, (frame) => this.emit(frame)),
          };
        } else if (data === "done") {
          doneFrames.push(this.envId);
        }
      }
    }

    vi.stubGlobal("WebSocket", PairingBroker);
    try {
      let latest: readonly ConnectRequest[] = [];
      const session = requestConnectKey(
        {
          origin: "https://connect.test",
          account: "b".repeat(64),
          token,
          label: "My Phone",
          machines: [
            { environmentId: "mac", label: "Mac", publicKey: machinePublicKey, online: true },
            { environmentId: "linux", label: "Linux", publicKey: machinePublicKey, online: true },
            { environmentId: "asleep", label: "Sleep", publicKey: machinePublicKey, online: false },
          ],
        },
        (size) => new Uint8Array(size).fill(3),
        (requests) => {
          latest = requests;
        },
      );

      await vi.waitFor(() => {
        expect(latest.find((r) => r.environmentId === "mac")?.progress).toBe("waiting");
        expect(latest.find((r) => r.environmentId === "linux")?.progress).toBe("waiting");
      });
      expect(latest.find((r) => r.environmentId === "asleep")?.progress).toBe("offline");
      // The host-computed code matches the client-computed code exactly.
      expect(latest.find((r) => r.environmentId === "mac")?.code).toBe(hostSeen.mac?.code);
      expect(latest.find((r) => r.environmentId === "linux")?.code).toBe(hostSeen.linux?.code);

      hostSeen.linux?.send({ declined: true });
      await vi.waitFor(() => {
        expect(latest.find((r) => r.environmentId === "linux")?.progress).toBe("declined");
      });
      expect(() => session.confirm("linux")).toThrow();

      hostSeen.mac?.send({ key: grantedKey });
      await vi.waitFor(() => {
        expect(latest.find((r) => r.environmentId === "mac")?.progress).toBe("accepted");
      });
      expect(doneFrames).toContain("mac");

      const confirmed = session.confirm("mac");
      expect(confirmed).toEqual({
        origin: "https://connect.test",
        account: "b".repeat(64),
        token,
        key: grantedKey,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("signs in via Cloud, redeems a one-time Connect ticket, and always logs out", async () => {
    const calls: string[] = [];
    const account = "c".repeat(64);
    let noAccount = false;

    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url === "https://cloud.test/v1/auth/email/start") {
        return Response.json({ request_id: "req-1" });
      }
      if (url === "https://cloud.test/v1/auth/email/verify") {
        return Response.json({ challenge_id: "ch-1" }, { status: 202 });
      }
      if (url === "https://cloud.test/v1/auth/2fa/verify") {
        return Response.json({ token: "session-secret" });
      }
      if (url === "https://cloud.test/v1/connect/token") {
        expect(init?.headers).toMatchObject({ Authorization: "Bearer session-secret" });
        return Response.json({ token: "kcct_ticket_1234567890" });
      }
      if (url === "https://connect.test/v1/cloud/join") {
        expect(init?.headers).toMatchObject({ Authorization: "Bearer kcct_ticket_1234567890" });
        if (noAccount) return Response.json({ error: "no_account" }, { status: 404 });
        return Response.json({
          account,
          claimed: false,
          machines: [
            { environmentId: "mac", label: "Mac", publicKey: "A".repeat(43), online: true },
          ],
        });
      }
      if (url === "https://cloud.test/v1/auth/logout") {
        return Response.json({ ok: true });
      }
      throw Error("Unexpected URL: " + url);
    });

    try {
      const cloud = createConnectCloud({
        cloudOrigin: "https://cloud.test",
        connectOrigin: "https://connect.test",
        deviceLabel: "My Phone",
      });
      const requestId = await cloud.startEmail("ada@example.com");
      const challenged = await cloud.verifyEmail(requestId, "123456");
      expect(challenged).toEqual({ status: "twoFactor", challengeId: "ch-1" });
      const signedIn = await cloud.verifyTwoFactor("ch-1", "654321");
      expect(signedIn).toEqual({ status: "signedIn", session: "session-secret" });

      const joined = await cloud.join("session-secret", (size) => new Uint8Array(size).fill(1));
      expect(joined.account).toBe(account);
      expect(joined.origin).toBe("https://connect.test");
      expect(joined.machines).toHaveLength(1);
      expect(calls.at(-1)).toBe("https://cloud.test/v1/auth/logout");

      noAccount = true;
      await expect(
        cloud.join("session-secret", (size) => new Uint8Array(size).fill(2)),
      ).rejects.toThrow(ConnectCloudError);
      expect(calls.at(-1)).toBe("https://cloud.test/v1/auth/logout");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
