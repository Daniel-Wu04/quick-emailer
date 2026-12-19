// The secret-keeping for Connect Gmail. One store key (GMAIL_STORE_KEY) gives two keys: a sealing key that encrypts
// each Gmail permission before it is kept in the database, and a state key that signs the value sent through Google's
// approval page, so the callback can tell the request was started here, by which user, and recently.
// Nothing here throws for bad input: a stored value or a state that does not open or check comes back as null.

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const STORE_KEY_BYTES = 32;
const SEALING_INFO = "quick-emailer/gmail-token/v1";
const STATE_INFO = "quick-emailer/oauth-state/v1";
const SEALED_VERSION = "v1";
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const STANDARD_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64URL = /^[A-Za-z0-9_-]*$/;

/** The two keys made from the store key: one seals stored values, one signs the state. */
export type StoreKeys = { sealing: CryptoKey; state: CryptoKey };
/** Which stored value is sealed. It is bound into the sealed text, so one cannot be used in place of the other. */
export type SealedField = "refresh" | "access";
/** What the state carries: who started connecting, the hash of the browser's nonce, and when it ends (seconds). */
export type StatePayload = { userId: string; nonceHash: string; expiresAt: number };

// Seconds since 1970, whole.
function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// Turns standard base64 text into bytes, or returns null when the text is not base64 at all.
function decodeBase64(base64: string): Uint8Array | null {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Base64url of some bytes, without padding. Works in slices so a large value does not overflow the call stack. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Decodes unpadded base64url, or returns null for anything `toBase64Url` would not have written. Rejecting the other
 * spellings of the same bytes means a changed character never decodes to the same value.
 */
export function fromBase64Url(text: string): Uint8Array | null {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  const standard = text.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = decodeBase64(standard +"=".repeat((4 - (text.length % 4)) % 4));
  if (bytes === null || toBase64Url(bytes) !== text) return null;
  return bytes;
}

/** Base64url of `count` random bytes. */
export function randomBase64Url(count: number): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(count)));
}

/** Base64url of the SHA-256 of a nonce: what the state carries in place of the nonce itself. */
export async function hashNonce(nonce: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(nonce))));
}

/**
 * Makes the sealing key and the state key from GMAIL_STORE_KEY with HKDF-SHA-256, never using its bytes directly.
 * Returns null when the store key is not standard base64 of exactly 32 bytes.
 */
export async function deriveStoreKeys(storeKey: string): Promise<StoreKeys | null> {
  if (storeKey.length % 4 !== 0 || !STANDARD_BASE64.test(storeKey)) return null;
  const raw = decodeBase64(storeKey);
  if (raw === null || raw.length !== STORE_KEY_BYTES) return null;
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const hkdf = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(info) });
  const [sealing, state] = await Promise.all([
    crypto.subtle.deriveKey(hkdf(SEALING_INFO), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    crypto.subtle.deriveKey(hkdf(STATE_INFO), base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, [
      "sign",
      "verify",
    ]),
  ]);
  return { sealing, state };
}

// The additional data that binds a sealed value to its user and field.
function boundTo(userId: string, field: SealedField): Uint8Array {
  return encoder.encode(`${userId}:${field}`);
}

/** Seals a value for one user and field with AES-GCM and a fresh IV. The text is `v1.<iv>.<ciphertext>`, base64url. */
export async function sealValue(keys: StoreKeys, userId: string, field: SealedField, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: boundTo(userId, field) },
    keys.sealing,
    encoder.encode(text),
  );
  return `${SEALED_VERSION}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`;
}

/**
 * Opens a value sealed by `sealValue` for the same user and field. Returns null for anything that does not open:
 * another key, user or field, changed text, or the wrong shape.
 */
export async function openSealed(
  keys: StoreKeys,
  userId: string,
  field: SealedField,
  stored: string,
): Promise<string | null> {
  const parts = stored.split(".");
  if (parts.length !== 3 || parts[0] !== SEALED_VERSION) return null;
  const iv = fromBase64Url(parts[1] as string);
  const sealed = fromBase64Url(parts[2] as string);
  if (iv === null || iv.length !== IV_BYTES || sealed === null || sealed.length < GCM_TAG_BYTES) return null;
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: boundTo(userId, field) },
      keys.sealing,
      sealed,
    );
    return strictDecoder.decode(opened);
  } catch {
    return null;
  }
}

/** Signs a state: `<base64url of the JSON payload>.<base64url of its HMAC>`. */
export async function signState(keys: StoreKeys, payload: StatePayload): Promise<string> {
  const json = JSON.stringify({ u: payload.userId, n: payload.nonceHash, e: payload.expiresAt });
  const body = toBase64Url(encoder.encode(json));
  const signature = await crypto.subtle.sign("HMAC", keys.state, encoder.encode(body));
  return `${body}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * Returns a state's payload when the state is unchanged since `signState` wrote it with this key and has not ended,
 * or null when its shape, signature, JSON, field types or end time is wrong.
 */
export async function checkState(keys: StoreKeys, state: string): Promise<StatePayload | null> {
  const parts = state.split(".");
  if (parts.length !== 2) return null;
  const body = parts[0] as string;
  const signature = fromBase64Url(parts[1] as string);
  if (signature === null) return null;
  let verified: boolean;
  try {
    verified = await crypto.subtle.verify("HMAC", keys.state, signature, encoder.encode(body));
  } catch {
    return null;
  }
  if (!verified) return null;

  const bytes = fromBase64Url(body);
  if (bytes === null) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(strictDecoder.decode(bytes));
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const { u, n, e } = payload as Record<string, unknown>;
  if (typeof u !== "string" || u === "" || typeof n !== "string" || n === "") return null;
  if (typeof e !== "number" || !Number.isFinite(e) || e <= nowInSeconds()) return null;
  return { userId: u, nonceHash: n, expiresAt: e };
}
