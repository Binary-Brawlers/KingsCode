import { describe, expect, it, vi } from "vite-plus/test";
import { ed25519 } from "@noble/curves/ed25519";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils";
import { base64urlnopad as b64 } from "@scure/base";
import { connectCipher } from "./connectCipher.ts";
import { clearConnect, parseConnectLink, syncConnect } from "./connect.ts";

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
      clearConnect();
      await expect(fetch(base + "/api/test")).rejects.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
