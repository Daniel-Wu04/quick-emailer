// Checks the secret-keeping for Connect Gmail: the store key, sealing and opening stored values, the signed state, and
// the base64url and nonce-hash helpers they rest on.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type StoreKeys,
  checkState,
  deriveStoreKeys,
  fromBase64Url,
  hashNonce,
  openSealed,
  sealValue,
  signState,
  toBase64Url,
} from "../src/worker/crypto";
import { SETTINGS, storeKeys } from "./helpers";

const NOW_SECONDS = 1_800_000_000;
const OTHER_STORE_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, () => 7)));
const TEXT = "google.refresh-1";
const PAYLOAD = { userId: "user-1", nonceHash: "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0", expiresAt: NOW_SECONDS + 600 };

const encoder = new TextEncoder();

// The text with the character at `index` replaced by another base64url character.
function changeAt(text: string, index: number): string {
  const replacement = text[index] === "A" ? "B" : "A";
  return `${text.slice(0, index)}${replacement}${text.slice(index + 1)}`;
}

// A state whose body is any text, signed with the real state key, for checking the payload checks one by one.
async function signedBody(keys: StoreKeys, body: Uint8Array): Promise<string> {
  const bodyText = toBase64Url(body);
  const signature = await crypto.subtle.sign("HMAC", keys.state, encoder.encode(bodyText));
  return `${bodyText}.${toBase64Url(new Uint8Array(signature))}`;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("base64url and the nonce hash", () => {
  it("writes base64url without padding and reads it back", () => {
    const bytes = Uint8Array.from([251, 255, 0, 1, 2]);
    expect(toBase64Url(bytes)).toBe("-_8AAQI");
    expect(fromBase64Url("-_8AAQI")).toEqual(bytes);
  });

  it.each([
    ["padding", "AA=="],
    ["standard base64 characters", "+/8AAQI"],
    ["a space", "AA AA"],
    ["an impossible length", "AAAAA"],
    ["another spelling of the same bytes", "AB"],
  ])("refuses base64url text with %s", (_label, text) => {
    expect(fromBase64Url(text)).toBeNull();
  });

  it("hashes a nonce as base64url of its SHA-256", async () => {
    expect(await hashNonce("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
  });
});

describe("the store key", () => {
  it("accepts standard base64 of 32 bytes", async () => {
    expect(await deriveStoreKeys(SETTINGS.GMAIL_STORE_KEY)).not.toBeNull();
  });

  it.each([
    ["empty", ""],
    ["16 bytes", btoa("a".repeat(16))],
    ["31 bytes", btoa("a".repeat(31))],
    ["33 bytes", btoa("a".repeat(33))],
    ["32 bytes without padding", SETTINGS.GMAIL_STORE_KEY.slice(0, -1)],
    ["32 bytes as base64url", btoa(String.fromCharCode(...Array.from({ length: 32 }, () => 255))).replace(/\//g, "_")],
    ["32 bytes with a space inside", `${SETTINGS.GMAIL_STORE_KEY.slice(0, 20)} ${SETTINGS.GMAIL_STORE_KEY.slice(20)}`],
    ["the placeholder from .dev.vars.example", "replace-with-the-output-of-openssl-rand-base64-32"],
    ["32 characters of text", "a".repeat(32)],
  ])("reports a store key that is %s as unusable", async (_label, storeKey) => {
    expect(await deriveStoreKeys(storeKey)).toBeNull();
  });

  it("does not seal with the store key's own bytes", async () => {
    const keys = await storeKeys();
    const sealed = await sealValue(keys, "user-1", "refresh", TEXT);
    const [, iv, ciphertext] = sealed.split(".") as [string, string, string];
    const rawBytes = Uint8Array.from(atob(SETTINGS.GMAIL_STORE_KEY), (character) => character.charCodeAt(0));
    const rawKey = await crypto.subtle.importKey("raw", rawBytes, "AES-GCM", false, ["decrypt"]);
    await expect(
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64Url(iv) as Uint8Array<ArrayBuffer>, additionalData: encoder.encode("user-1:refresh") },
        rawKey,
        fromBase64Url(ciphertext) as Uint8Array<ArrayBuffer>,
      ),
    ).rejects.toThrow();
  });
});

describe("sealing a stored value", () => {
  it("opens what it sealed, for the same user and field", async () => {
    const keys = await storeKeys();
    const sealed = await sealValue(keys, "user-1", "refresh", TEXT);
    expect(await openSealed(keys, "user-1", "refresh", sealed)).toBe(TEXT);
  });

  it("opens text with accents, Chinese and an emoji", async () => {
    const keys = await storeKeys();
    const text = "Héllo 你好 🎉";
    expect(await openSealed(keys, "user-1", "access", await sealValue(keys, "user-1", "access", text))).toBe(text);
  });

  it("writes v1, a 12-byte IV and the ciphertext, in base64url, and never the text itself", async () => {
    const keys = await storeKeys();
    const sealed = await sealValue(keys, "user-1", "refresh", TEXT);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(fromBase64Url(sealed.split(".")[1] as string)).toHaveLength(12);
    expect(sealed).not.toContain(TEXT);
  });

  it("seals the same text differently each time", async () => {
    const keys = await storeKeys();
    const first = await sealValue(keys, "user-1", "refresh", TEXT);
    const second = await sealValue(keys, "user-1", "refresh", TEXT);
    expect(first).not.toBe(second);
    expect(first.split(".")[1]).not.toBe(second.split(".")[1]);
    expect(await openSealed(keys, "user-1", "refresh", second)).toBe(TEXT);
  });

  it("returns null when opened for another user", async () => {
    const keys = await storeKeys();
    const sealed = await sealValue(keys, "user-1", "refresh", TEXT);
    expect(await openSealed(keys, "user-2", "refresh", sealed)).toBeNull();
  });

  it("returns null when opened as another field", async () => {
    const keys = await storeKeys();
    const sealed = await sealValue(keys, "user-1", "refresh", TEXT);
    expect(await openSealed(keys, "user-1", "access", sealed)).toBeNull();
  });

  it("returns null when opened with another key", async () => {
    const sealed = await sealValue(await storeKeys(), "user-1", "refresh", TEXT);
    expect(await openSealed(await storeKeys(OTHER_STORE_KEY), "user-1", "refresh", sealed)).toBeNull();
  });

  it("returns null when any one character is changed", async () => {
    const keys = await storeKeys();
    const sealed = await sealValue(keys, "user-1", "refresh", TEXT);
    for (let index = 0; index < sealed.length; index += 1) {
      expect(await openSealed(keys, "user-1", "refresh", changeAt(sealed, index))).toBeNull();
    }
  });

  it("returns null for malformed stored text", async () => {
    const keys = await storeKeys();
    const sealed = await sealValue(keys, "user-1", "refresh", TEXT);
    const [, iv, ciphertext] = sealed.split(".") as [string, string, string];
    const malformed = [
      "",
      "v1",
      "v1..",
      TEXT,
      `v2.${iv}.${ciphertext}`,
      `v1.${iv}.${ciphertext}.extra`,
      `v1.${iv}`,
      `v1.${iv.slice(0, 12)}.${ciphertext}`,
      `v1.${iv}.${ciphertext.slice(0, 20)}`,
      `v1.${iv}=.${ciphertext}`,
      `v1.${iv}.${ciphertext}==`,
      "v1.@@@@.####",
    ];
    for (const stored of malformed) {
      expect(await openSealed(keys, "user-1", "refresh", stored)).toBeNull();
    }
  });
});

describe("the signed state", () => {
  it("checks a state it signed and returns its payload", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    const keys = await storeKeys();
    const state = await signState(keys, PAYLOAD);
    expect(await checkState(keys, state)).toEqual(PAYLOAD);
  });

  it("checks a state until its last second, and not from its end time on", async () => {
    const keys = await storeKeys();
    vi.setSystemTime(NOW_SECONDS * 1000);
    const state = await signState(keys, PAYLOAD);
    vi.setSystemTime((NOW_SECONDS + 599) * 1000);
    expect(await checkState(keys, state)).toEqual(PAYLOAD);
    vi.setSystemTime((NOW_SECONDS + 600) * 1000);
    expect(await checkState(keys, state)).toBeNull();
    vi.setSystemTime((NOW_SECONDS + 3600) * 1000);
    expect(await checkState(keys, state)).toBeNull();
  });

  it("does not check a state with any one character changed", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    const keys = await storeKeys();
    const state = await signState(keys, PAYLOAD);
    for (let index = 0; index < state.length; index += 1) {
      expect(await checkState(keys, changeAt(state, index))).toBeNull();
    }
  });

  it("does not check a state signed with another key", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    const state = await signState(await storeKeys(OTHER_STORE_KEY), PAYLOAD);
    expect(await checkState(await storeKeys(), state)).toBeNull();
  });

  it("does not check a state whose signature belongs to another payload", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    const keys = await storeKeys();
    const mine = await signState(keys, PAYLOAD);
    const theirs = await signState(keys, { ...PAYLOAD, userId: "user-2" });
    const swapped = `${theirs.split(".")[0]}.${mine.split(".")[1]}`;
    expect(await checkState(keys, swapped)).toBeNull();
  });

  it.each(["", "abc", "a.b.c", ".", "abc."])("does not check the malformed state %j", async (state) => {
    expect(await checkState(await storeKeys(), state)).toBeNull();
  });

  it.each([
    ["not JSON", "not json"],
    ["a JSON array", "[]"],
    ["JSON null", "null"],
    ["a number user", JSON.stringify({ u: 7, n: "hash", e: NOW_SECONDS + 600 })],
    ["an empty user", JSON.stringify({ u: "", n: "hash", e: NOW_SECONDS + 600 })],
    ["no nonce hash", JSON.stringify({ u: "user-1", e: NOW_SECONDS + 600 })],
    ["a text end time", JSON.stringify({ u: "user-1", n: "hash", e: String(NOW_SECONDS + 600) })],
    ["no end time", JSON.stringify({ u: "user-1", n: "hash" })],
  ])("does not check a correctly signed state whose payload is %s", async (_label, json) => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    const keys = await storeKeys();
    expect(await checkState(keys, await signedBody(keys, encoder.encode(json)))).toBeNull();
  });

  it("does not check a correctly signed state whose payload is not UTF-8", async () => {
    const keys = await storeKeys();
    expect(await checkState(keys, await signedBody(keys, Uint8Array.from([0xff, 0xfe, 0x7b, 0x7d])))).toBeNull();
  });
});
