// Shared test helpers: the settings the tests hand to the app, and a fake for every outside request.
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
