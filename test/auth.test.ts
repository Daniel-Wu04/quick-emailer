// Checks the sign-in check through GET /api/google/status: token reading, settings, and every Supabase outcome.
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/worker/index";
import { type Bindings, type SignedInUser } from "../src/worker/auth";
import {
  type FakeAnswer,
  LISTED,
  NOT_LISTED,
  SETTINGS,
  SUPABASE_TOKEN,
  fakeOutside,
  fullEnv,
  jsonReply,
} from "./helpers";

const STATUS_PATH = "/api/google/status";
const TOKEN_REQUIRED = "A Supabase access token is required.";
const SESSION_INVALID = "The Supabase session is invalid or expired.";
const COULD_NOT_VERIFY = "Supabase Auth could not verify the session.";
const UNAVAILABLE = "Supabase Auth is temporarily unavailable.";
const NOT_LISTED_REPLY = { detail: "This account does not have access to Quick Emailer.", code: "not_listed" };
const LIST_UNCHECKED = "The access list could not be checked. Try again.";
// The body Supabase sends when the database refuses to run is_listed (measured on the hosted project).
const PERMISSION_DENIED = {
  code: "42501",
  details: null,
  hint: null,
  message: "permission denied for function is_listed",
};
const USER = { id: "user-1", email: "person@example.com" } satisfies SignedInUser;

function getStatus(headers: Record<string, string>, settings: Bindings = fullEnv()) {
  return app.request(STATUS_PATH, { headers }, settings);
}

function signedIn(extra: Record<string, string> = {}) {
  return { Authorization: `Bearer ${SUPABASE_TOKEN}`, ...extra };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reading the caller's token", () => {
  it("answers 401 asking for a bearer token when there is no Authorization header", async () => {
    const recorded = fakeOutside({});
    const response = await getStatus({});
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: TOKEN_REQUIRED });
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(0);
  });

  it.each([
    "Basic abc",
    "Bearer",
    "Bearer    ",
    "Bearer a b",
    "Bearer a\tb",
    'Bearer a"b',
    "Bearer a,b",
    "Bearer a;b",
    `Bearer ${"a".repeat(8193)}`,
  ])("answers 401 without asking Supabase for the header %j", async (authorization) => {
    const recorded = fakeOutside({});
    const response = await getStatus({ Authorization: authorization });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: TOKEN_REQUIRED });
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(0);
  });

  it("accepts a lower-case bearer scheme", async () => {
    fakeOutside({ supabase: () => jsonReply(USER) });
    const response = await getStatus({ Authorization: `bearer ${SUPABASE_TOKEN}` });
    expect(response.status).toBe(200);
  });
});

describe("reading the settings", () => {
  it.each([
    ["without SUPABASE_URL", { SUPABASE_PUBLISHABLE_KEY: SETTINGS.SUPABASE_PUBLISHABLE_KEY }, "SUPABASE_URL"],
    ["with a blank SUPABASE_URL", { ...SETTINGS, SUPABASE_URL: "   " }, "SUPABASE_URL"],
    ["without SUPABASE_PUBLISHABLE_KEY", { SUPABASE_URL: SETTINGS.SUPABASE_URL }, "SUPABASE_PUBLISHABLE_KEY"],
  ])("answers 503 naming the missing setting %s", async (_label, settings: Bindings, missing) => {
    const recorded = fakeOutside({});
    const response = await getStatus(signedIn(), settings);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: `Server configuration is missing ${missing}.` });
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(0);
  });
});

describe("asking Supabase who the caller is", () => {
  it.each([
    ["as set", SETTINGS.SUPABASE_URL],
    ["with trailing slashes", `${SETTINGS.SUPABASE_URL}///`],
  ])("sends one GET to the user address with the token and key, with SUPABASE_URL %s", async (_label, url) => {
    const recorded = fakeOutside({ supabase: () => jsonReply(USER) });
    const response = await getStatus(signedIn(), fullEnv({ SUPABASE_URL: url }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: false, email: null });
    expect(recorded.supabase).toHaveLength(1);
    expect(recorded.list).toHaveLength(1);
    expect(recorded.gmail).toHaveLength(0);
    const request = recorded.supabase[0] as Request;
    expect(request.url).toBe("https://project.supabase.test/auth/v1/user");
    expect(request.method).toBe("GET");
    expect(request.headers.get("Authorization")).toBe(`Bearer ${SUPABASE_TOKEN}`);
    expect(request.headers.get("apikey")).toBe("test-publishable-key");
  });

  it("lets in a Supabase user without an email", async () => {
    fakeOutside({ supabase: () => jsonReply({ id: "user-1" }) });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: false, email: null });
  });

  it.each([401, 403])("answers 401 asking for a bearer token when Supabase answers %i", async (status) => {
    fakeOutside({ supabase: () => jsonReply({ message: "invalid" }, status) });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: SESSION_INVALID });
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it.each([
    ["status 500", () => jsonReply({ message: "error" }, 500)],
    ["status 404", () => jsonReply({ message: "missing" }, 404)],
    ["200 with <html>", () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["200 with {}", () => jsonReply({})],
    ['200 with {"id":7}', () => jsonReply({ id: 7 })],
    ['200 with {"id":""}', () => jsonReply({ id: "" })],
    ["200 with []", () => jsonReply([])],
    ["200 with null", () => jsonReply(null)],
  ])("answers 503 could-not-verify when Supabase answers %s", async (_label, answer) => {
    fakeOutside({ supabase: answer });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: COULD_NOT_VERIFY });
  });

  it.each([
    ["a network failure", new TypeError("Network connection lost")],
    ["a time-out", new DOMException("timed out", "TimeoutError")],
  ])("answers 503 temporarily-unavailable on %s", async (_label, error) => {
    fakeOutside({ supabase: error });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: UNAVAILABLE });
  });
});

describe("asking Supabase whether the caller is on the list", () => {
  it.each([
    ["as set", SETTINGS.SUPABASE_URL],
    ["with trailing slashes", `${SETTINGS.SUPABASE_URL}///`],
  ])("sends one POST to the list address with token, key and body {}, with SUPABASE_URL %s", async (_label, url) => {
    const recorded = fakeOutside({ supabase: () => jsonReply(USER), list: LISTED });
    const response = await getStatus(signedIn(), fullEnv({ SUPABASE_URL: url }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: false, email: null });
    expect(recorded.supabase).toHaveLength(1);
    expect(recorded.list).toHaveLength(1);
    const request = recorded.list[0] as Request;
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://project.supabase.test/rest/v1/rpc/is_listed");
    expect(request.headers.get("Authorization")).toBe(`Bearer ${SUPABASE_TOKEN}`);
    expect(request.headers.get("apikey")).toBe("test-publishable-key");
    expect(request.headers.get("Content-Type")?.startsWith("application/json")).toBe(true);
    expect(await request.text()).toBe("{}");
  });

  it("answers 403 not_listed without asking for a bearer token when the list answers false", async () => {
    const recorded = fakeOutside({ supabase: () => jsonReply(USER), list: NOT_LISTED });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(NOT_LISTED_REPLY);
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(recorded.list).toHaveLength(1);
  });

  it("answers 401 asking for a bearer token when the list answers 401", async () => {
    const recorded = fakeOutside({
      supabase: () => jsonReply(USER),
      list: () => jsonReply({ message: "invalid" }, 401),
    });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: SESSION_INVALID });
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(recorded.list).toHaveLength(1);
  });

  it.each([
    ["status 403 (the database refused the call)", () => jsonReply(PERMISSION_DENIED, 403)],
    ["status 404", () => jsonReply({ message: "missing" }, 404)],
    ["status 500", () => jsonReply({ message: "error" }, 500)],
    ['200 with "true"', () => jsonReply("true")],
    ["200 with 1", () => jsonReply(1)],
    ["200 with null", () => jsonReply(null)],
    ["200 with {}", () => jsonReply({})],
    ["200 with [true]", () => jsonReply([true])],
    ["200 with <html>", () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    [
      "200 with an empty body",
      () => new Response("", { status: 200, headers: { "Content-Type": "application/json" } }),
    ],
    ["a network failure", new TypeError("Network connection lost")],
    ["a time-out", new DOMException("timed out", "TimeoutError")],
  ])("answers 503 could-not-check when the list answers %s", async (_label, answer: FakeAnswer) => {
    const recorded = fakeOutside({ supabase: () => jsonReply(USER), list: answer });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: LIST_UNCHECKED });
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(recorded.list).toHaveLength(1);
  });

  it.each([
    ["answers 401", () => jsonReply({ message: "invalid" }, 401), 401],
    ["answers 500", () => jsonReply({ message: "error" }, 500), 503],
    ["fails on the network", new TypeError("Network connection lost"), 503],
  ])("does not ask the list when the user check %s", async (_label, answer: FakeAnswer, status) => {
    const recorded = fakeOutside({ supabase: answer, list: LISTED });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(status);
    expect(recorded.supabase).toHaveLength(1);
    expect(recorded.list).toHaveLength(0);
  });
});

describe("failure replies", () => {
  it.each([
    ["401", () => jsonReply({ message: "invalid" }, 401), LISTED, 401],
    ["403", () => jsonReply(USER), NOT_LISTED, 403],
    ["503", () => jsonReply({ message: "error" }, 500), LISTED, 503],
  ])("a %s reply is uncacheable, not sniffable and does not echo the token", async (_label, answer, list, status) => {
    fakeOutside({ supabase: answer, list });
    const response = await getStatus(signedIn());
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await response.text()).not.toContain(SUPABASE_TOKEN);
  });
});

describe("unknown Gmail addresses", () => {
  const paths = ["/api/gmail/nope", "/api/gmail/messages", "/api/gmail/auth/status"];
  it.each(paths)("answers 404 for GET %s without asking Supabase", async (path) => {
    const recorded = fakeOutside({});
    const response = await app.request(path, { headers: signedIn() }, SETTINGS);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ detail: "Not found." });
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(0);
  });
});
