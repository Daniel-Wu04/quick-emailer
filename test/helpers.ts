// Shared test helpers: the settings the tests hand to the app, a fake for every outside request, and decoders for
// the raw message the Worker sends to Gmail.
import { vi } from "vitest";
import type { Bindings } from "../src/worker/auth";

/** Settings the tests pass to the app in place of real ones. */
export const SETTINGS = {
  SUPABASE_URL: "https://project.supabase.test",
  SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
} satisfies Bindings;

/** The caller's Supabase token in every test. */
export const SUPABASE_TOKEN = "supabase.token-1";
/** The caller's Google token in every test. */
export const GOOGLE_TOKEN = "google.token-1";

/** What a faked outside service does: answer with a response, build one per request, or throw an error. */
export type FakeAnswer = Response | (() => Response) | Error;
/** The requests the Worker sent, one list per outside service. */
export type RecordedRequests = { supabase: Request[]; gmail: Request[] };

const ORIGINS = {
  supabase: "https://project.supabase.test/",
  gmail: "https://gmail.googleapis.com/",
} as const;

/** Replaces `fetch` with a fake that answers for Supabase and Gmail and throws for any other address. */
export function fakeOutside(answers: { supabase?: FakeAnswer; gmail?: FakeAnswer }): RecordedRequests {
  const recorded: RecordedRequests = { supabase: [], gmail: [] };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const side = request.url.startsWith(ORIGINS.supabase)
      ? "supabase"
      : request.url.startsWith(ORIGINS.gmail)
        ? "gmail"
        : null;
    if (side === null) throw new Error(`Unexpected outside request to ${request.url}`);
    recorded[side].push(request);
    const answer = answers[side];
    if (answer === undefined) throw new Error(`No answer was set for ${side}`);
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer() : answer;
  });
  return recorded;
}

/** A JSON reply from a faked outside service. */
export function jsonReply(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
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
