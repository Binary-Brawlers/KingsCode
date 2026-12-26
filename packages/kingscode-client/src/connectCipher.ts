import { gcm } from "@noble/ciphers/aes";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils";
import { base64urlnopad as b64 } from "@scure/base";

/** Each stream has fresh nonces from both peers and separate directional keys.
 * Fragment flag and bytes share one tag. The implicit counter enforces order. */
export function connectCipher(key: string, context: string) {
  const material = hmac(sha256, utf8ToBytes(key), utf8ToBytes(context));
  let sequence = 0;
  let size = 0;
  let parts: Uint8Array[] = [];
  const next = () => {
    const nonce = new Uint8Array(12);
    const view = new DataView(nonce.buffer);
    view.setUint32(4, Math.floor(sequence / 0x100000000));
    view.setUint32(8, sequence++);
    return gcm(material, nonce);
  };
  return {
    send(value: unknown, emit: (data: string) => void) {
      for (const data of this.frames(value)) emit(data);
    },
    *frames(value: unknown) {
      const data = utf8ToBytes(JSON.stringify(value));
      const limit = 128 * 1024;
      for (let start = 0; start < data.length; start += limit) {
        const chunk = data.subarray(start, start + limit);
        const last = Number(start + limit >= data.length);
        yield b64.encode(next().encrypt(concatBytes(Uint8Array.of(last), chunk)));
      }
    },
    read(raw: string): Record<string, unknown> | undefined {
      const data = next().decrypt(b64.decode(raw));
      size += data.length;
      if (size > 64 * 1024 * 1024 || (data[0] !== 0 && data[0] !== 1))
        throw Error("Invalid Connect fragment");
      parts.push(data.subarray(1));
      if (!data[0]) return;
      const value = JSON.parse(new TextDecoder().decode(concatBytes(...parts)));
      parts = [];
      size = 0;
      return value;
    },
  };
}
