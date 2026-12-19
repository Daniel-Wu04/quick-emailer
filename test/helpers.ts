// Shared test helpers: the settings and database the tests hand to the app, a fake for every outside request, the
// stored Gmail connection (seeded, read back and cleared, sealed with the Worker's own code), and decoders for the raw
// message the Worker sends to Gmail.
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import type { Bindings } from "../src/worker/auth";
import { type SealedField, type StoreKeys, deriveStoreKeys, openSealed, sealValue } from "../src/worker/crypto";

/** Settings the tests pass to the app in place of real ones. */
export const SETTINGS = {
  SUPABASE_URL: "https://project.supabase.test",
  SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
  GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  // Base64 of the 32 bytes 0, 1, 2, ..., 31.
  GMAIL_STORE_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
} satisfies Bindings;

/** The settings plus the test database, for requests that reach a route using the database. */
export function fullEnv(overrides: Bindings = {}): Bindings {
  return { ...SETTINGS, DB: env.DB, ...overrides };
}

/** The caller's Supabase token in every test. */
export const SUPABASE_TOKEN = "supabase.token-1";
/** The caller's Supabase user id, as the faked Supabase reports it. */
export const USER_ID = "user-1";
/** The Google access token the tests store for the caller. */
export const GOOGLE_TOKEN = "google.token-1";
/** The Google refresh token (the long-lived permission) the tests store for the caller. */
export const GOOGLE_REFRESH_TOKEN = "google.refresh-1";
/** The Gmail address the tests store as connected. */
export const GOOGLE_EMAIL = "sender@example.com";
/** The scope that lets the Worker send as the person. */
export const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

/** What a faked outside service does: answer with a response, build one per request, or throw an error. */
export type FakeAnswer = Response | ((request: Request) => Response | Promise<Response>) | Error;
/**
 * The requests the Worker sent, one list per outside service. `list` holds the allow-list checks; `supabase` holds
 * every other Supabase request (the user check).
 */
export type RecordedRequests = { supabase: Request[]; list: Request[]; gmail: Request[]; google: Request[] };

// The allow list's address; matched before `supabase`, since both begin with the Supabase address.
const LIST_ADDRESS = "https://project.supabase.test/rest/v1/rpc/is_listed";
const ORIGINS = {
  supabase: "https://project.supabase.test/",
  gmail: "https://gmail.googleapis.com/",
  google: "https://oauth2.googleapis.com/",
} as const;
const SIDES = ["supabase", "gmail", "google"] as const;

// Names the outside service an address belongs to, or undefined for an address no fake answers.
function sideOf(url: string): keyof RecordedRequests | undefined {
  if (url === LIST_ADDRESS) return "list";
  return SIDES.find((name) => url.startsWith(ORIGINS[name]));
}

/**
 * Replaces `fetch` with a fake that answers for Supabase (the user check), the allow list, Gmail and Google's token
 * and revoke addresses, and throws for any other address. When no `list` answer is given, the allow list answers
 * `true` (the caller is on the list); every other side without an answer throws "No answer was set for …". An answer
 * built per request is given a copy, so the recorded request can still be read.
 */
export function fakeOutside(answers: {
  supabase?: FakeAnswer;
  list?: FakeAnswer;
  gmail?: FakeAnswer;
  google?: FakeAnswer;
}): RecordedRequests {
  const recorded: RecordedRequests = { supabase: [], list: [], gmail: [], google: [] };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const side = sideOf(request.url);
    if (side === undefined) throw new Error(`Unexpected outside request to ${request.url}`);
    recorded[side].push(request);
    const answer = side === "list" ? (answers.list ?? LISTED) : answers[side];
    if (answer === undefined) throw new Error(`No answer was set for ${side}`);
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(request.clone()) : answer;
  });
  return recorded;
}

/** A JSON reply from a faked outside service. */
export function jsonReply(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

/** The allow list's answer for a caller on the list. */
export const LISTED = () => jsonReply(true);
/** The allow list's answer for a caller not on the list. */
export const NOT_LISTED = () => jsonReply(false);

/** Reads a recorded request's form body into its fields. */
export async function readForm(request: Request): Promise<Record<string, string>> {
  const text = new TextDecoder().decode(await request.arrayBuffer());
  return Object.fromEntries(new URLSearchParams(text));
}

/** The keys the Worker makes from a store key (the test one unless another is given). */
export async function storeKeys(storeKey: string = SETTINGS.GMAIL_STORE_KEY): Promise<StoreKeys> {
  const keys = await deriveStoreKeys(storeKey);
  if (keys === null) throw new Error("The store key is unusable.");
  return keys;
}

/** A stored connection, as the test database holds it. */
export type ConnectionRow = {
  user_id: string;
  google_email: string;
  refresh_token_enc: string;
  access_token_enc: string | null;
  access_token_expires_at: number | null;
  scopes: string;
  connected_at: number;
  updated_at: number;
};

/** What `seedConnection` stores, where it differs from a connection whose access token has an hour left. */
export type SeedOptions = {
  email?: string;
  refreshToken?: string;
  /** Stored as it is in place of the sealed refresh token. */
  refreshTokenEnc?: string;
  /** Null stores no access token. */
  accessToken?: string | null;
  /** Stored as it is in place of the sealed access token. */
  accessTokenEnc?: string;
  /** Seconds since 1970; null stores no end time. */
  accessTokenExpiresAt?: number | null;
  scopes?: string;
  /** Seals with these keys in place of the test ones. */
  keys?: StoreKeys;
};

/** Stores a connection for a user, sealed with the Worker's own code. By default its access token has an hour left. */
export async function seedConnection(userId: string, options: SeedOptions = {}): Promise<void> {
  const keys = options.keys ?? (await storeKeys());
  const now = Math.floor(Date.now() / 1000);
  const accessToken = options.accessToken === undefined ? GOOGLE_TOKEN : options.accessToken;
  const refreshEnc =
    options.refreshTokenEnc ?? (await sealValue(keys, userId, "refresh", options.refreshToken ?? GOOGLE_REFRESH_TOKEN));
  const accessEnc =
    options.accessTokenEnc ?? (accessToken === null ? null : await sealValue(keys, userId, "access", accessToken));
  const expiresAt = options.accessTokenExpiresAt === undefined ? now + 3600 : options.accessTokenExpiresAt;
  await env.DB.prepare(
    `INSERT INTO gmail_connections (user_id, google_email, refresh_token_enc, access_token_enc,
       access_token_expires_at, scopes, connected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(userId, options.email ?? GOOGLE_EMAIL, refreshEnc, accessEnc, expiresAt, options.scopes ?? SEND_SCOPE, now, now)
    .run();
}

/** Reads a user's stored connection, or null when there is none. */
export function readConnection(userId: string): Promise<ConnectionRow | null> {
  return env.DB.prepare("SELECT * FROM gmail_connections WHERE user_id = ?").bind(userId).first<ConnectionRow>();
}

/** Counts the stored connections, for all users. */
export async function countConnections(): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM gmail_connections").first<{ count: number }>();
  return row?.count ?? 0;
}

/** Deletes every stored connection. */
export async function clearConnections(): Promise<void> {
  await env.DB.prepare("DELETE FROM gmail_connections").run();
}

/** Opens a stored token with the Worker's own code and the test key, or returns null when it does not open. */
export async function openStored(userId: string, field: SealedField, stored: string | null): Promise<string | null> {
  return stored === null ? null : openSealed(await storeKeys(), userId, field, stored);
}

/** A raw message taken apart for checking. */
export type DecodedMessage = {
  /** The header lines exactly as written, folded lines kept apart. */
  headerLines: string[];
  /** The header fields, with each folded continuation joined back onto its field. */
  headers: string[];
  /** The base64 body lines exactly as written. */
  bodyLines: string[];
  /** The body decoded to text. */
  body: string;
};

const fatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function base64ToBytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

/** Decodes a base64url raw message and splits it into header and body at the first empty line. */
export function decodeRaw(raw: string): DecodedMessage {
  const text = fatalDecoder.decode(base64ToBytes(raw.replace(/-/g, "+").replace(/_/g, "/")));
  const split = text.indexOf("\r\n\r\n");
  if (split === -1) throw new Error("The message has no empty line between header and body.");
  const headerLines = text.slice(0, split).split("\r\n");
  const bodyText = text.slice(split + 4);
  const bodyLines = (bodyText.endsWith("\r\n") ? bodyText.slice(0, -2) : bodyText).split("\r\n");
  const headers: string[] = [];
  for (const line of headerLines) {
    if (line.startsWith(" ") && headers.length > 0) headers[headers.length - 1] += line;
    else headers.push(line);
  }
  return { headerLines, headers, bodyLines, body: fatalDecoder.decode(base64ToBytes(bodyLines.join(""))) };
}

/** Returns the value of the one header field with this name, or throws when there is not exactly one. */
export function headerValue(message: DecodedMessage, name: string): string {
  const matches = message.headers.filter((field) => field.startsWith(`${name}: `));
  if (matches.length !== 1) throw new Error(`Expected one ${name} field, found ${matches.length}.`);
  return (matches[0] as string).slice(name.length + 2);
}

/** Decodes a subject written as RFC 2047 encoded-words, each word on its own, and joins the results. */
export function decodeEncodedWords(value: string): string {
  return value
    .split(/\s+/)
    .map((word) => {
      const match = /^=\?UTF-8\?B\?([A-Za-z0-9+/]+={0,2})\?=$/.exec(word);
      if (match === null) throw new Error(`Not an encoded-word: ${word}`);
      return fatalDecoder.decode(base64ToBytes(match[1] as string));
    })
    .join("");
}
