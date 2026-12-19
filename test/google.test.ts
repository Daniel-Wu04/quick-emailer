// Checks Connect Gmail under /api/google: connect (the Google address and the cookie handed to the browser), Google's
// callback (every result, and what is stored), status, and disconnect (revoking at Google, deleting the permission).
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/worker/index";
import type { Bindings } from "../src/worker/auth";
import { type StoreKeys, checkState, hashNonce, signState, toBase64Url } from "../src/worker/crypto";
import {
  type FakeAnswer,
  GOOGLE_EMAIL,
  GOOGLE_REFRESH_TOKEN,
  GOOGLE_TOKEN,
  NOT_LISTED,
  SEND_SCOPE,
  SETTINGS,
  SUPABASE_TOKEN,
  USER_ID,
  clearConnections,
  countConnections,
  fakeOutside,
  fullEnv,
  jsonReply,
  openStored,
  readConnection,
  readForm,
  seedConnection,
  storeKeys,
} from "./helpers";

const ORIGIN = "http://localhost:5173";
const HTTPS_ORIGIN = "https://emailer.example.com";
const NOW_SECONDS = 1_800_000_000;
const OTHER_STORE_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, () => 7)));
const SUPABASE_USER = () => jsonReply({ id: USER_ID, email: "person@example.com" });
const SIGNED_IN = { Authorization: `Bearer ${SUPABASE_TOKEN}` };
const NONCE = "nonce-from-the-browser-cookie-0123456789abcd";
const AUTH_CODE = "4/auth-code-1";
const NEW_ACCESS_TOKEN = "google.token-new";
const NEW_REFRESH_TOKEN = "google.refresh-new";
const CONNECTED_EMAIL = "connected@example.com";
const GRANTED_SCOPES = `openid ${SEND_SCOPE} https://www.googleapis.com/auth/userinfo.email`;
const VERIFIED_CLAIMS = { iss: "https://accounts.google.com", sub: "1234", email: CONNECTED_EMAIL, email_verified: true };
const TOKEN_REQUIRED = "A Supabase access token is required.";
const NOT_LISTED_REPLY = { detail: "This account does not have access to Quick Emailer.", code: "not_listed" };
const COOKIE_CLEARED = "qe_google_state=; HttpOnly; SameSite=Lax; Path=/api/google; Max-Age=0";
const SECRETS = [
  NEW_ACCESS_TOKEN,
  NEW_REFRESH_TOKEN,
  GOOGLE_TOKEN,
  GOOGLE_REFRESH_TOKEN,
  SETTINGS.GOOGLE_CLIENT_SECRET,
  AUTH_CODE,
];

const encoder = new TextEncoder();

// An ID token as Google writes it: header, claims and signature, the first two as base64url JSON.
function idToken(claims: unknown): string {
  const part = (value: unknown) => toBase64Url(encoder.encode(JSON.stringify(value)));
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.c2lnbmF0dXJl`;
}

// Google's answer to the code exchange; a field set to undefined is left out.
function tokenAnswer(overrides: Record<string, unknown> = {}): () => Response {
  return () =>
    jsonReply({
      access_token: NEW_ACCESS_TOKEN,
      expires_in: 3599,
      refresh_token: NEW_REFRESH_TOKEN,
      scope: GRANTED_SCOPES,
      token_type: "Bearer",
      id_token: idToken(VERIFIED_CLAIMS),
      ...overrides,
    });
}

// A state as connect would make it, for a user and the browser holding `nonce`.
async function makeState(
  options: { userId?: string; nonce?: string; expiresAt?: number; keys?: StoreKeys } = {},
): Promise<string> {
  return signState(options.keys ?? (await storeKeys()), {
    userId: options.userId ?? USER_ID,
    nonceHash: await hashNonce(options.nonce ?? NONCE),
    expiresAt: options.expiresAt ?? Math.floor(Date.now() / 1000) + 600,
  });
}

// Checks that nothing secret is in a reply's body, Location or Set-Cookie. Every request helper below runs it, so it
// holds for every reply in this file.
async function withoutSecrets(pending: Response | Promise<Response>): Promise<Response> {
  const response = await pending;
  const body = await response.clone().text();
  for (const secret of SECRETS) {
    expect(body).not.toContain(secret);
    expect(response.headers.get("Location") ?? "").not.toContain(secret);
    expect(response.headers.get("Set-Cookie") ?? "").not.toContain(secret);
  }
  return response;
}

function connect(origin = ORIGIN, settings: Bindings = fullEnv(), headers: Record<string, string> = SIGNED_IN) {
  return withoutSecrets(app.request(`${origin}/api/google/connect`, { method: "POST", headers }, settings));
}

function callback(
  query: Record<string, string>,
  options: { cookie?: string | null; origin?: string; settings?: Bindings; headers?: Record<string, string> } = {},
) {
  const cookie = options.cookie === undefined ? NONCE : options.cookie;
  const headers: Record<string, string> = { ...options.headers };
  if (cookie !== null) headers.Cookie = `qe_google_state=${cookie}`;
  const url = `${options.origin ?? ORIGIN}/api/google/callback?${new URLSearchParams(query).toString()}`;
  return withoutSecrets(app.request(url, { headers }, options.settings ?? fullEnv()));
}

function getStatus(settings: Bindings = fullEnv(), headers: Record<string, string> = SIGNED_IN) {
  return withoutSecrets(app.request(`${ORIGIN}/api/google/status`, { headers }, settings));
}

function disconnect(settings: Bindings = fullEnv(), headers: Record<string, string> = SIGNED_IN) {
  return withoutSecrets(app.request(`${ORIGIN}/api/google/disconnect`, { method: "POST", headers }, settings));
}

// Checks the callback's reply: a redirect to `/?gmail=<result>` with the cookie cleared and an empty body.
async function expectCallbackResult(response: Response, result: string, origin = ORIGIN): Promise<void> {
  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toBe(`${origin}/?gmail=${result}`);
  const secure = origin.startsWith("https:") ? "; Secure" : "";
  expect(response.headers.get("Set-Cookie")).toBe(`${COOKIE_CLEARED}${secure}`);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.text()).toBe("");
}

// The nonce from a connect reply's Set-Cookie header.
function cookieNonce(response: Response): string {
  const match = /^qe_google_state=([^;]*);/.exec(response.headers.get("Set-Cookie") ?? "");
  if (match === null) throw new Error("The reply set no state cookie.");
  return match[1] as string;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await clearConnections();
});

describe("POST /api/google/connect", () => {
  it("answers 401 without asking Supabase or Google when the caller is not signed in", async () => {
    const recorded = fakeOutside({});
    const response = await connect(ORIGIN, fullEnv(), {});
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: TOKEN_REQUIRED });
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
    expect(recorded.google).toHaveLength(0);
  });

  it("answers 403 not_listed without a cookie or asking Google when the caller is not on the list", async () => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER, list: NOT_LISTED, google: tokenAnswer() });
    const response = await connect();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(NOT_LISTED_REPLY);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(recorded.google).toHaveLength(0);
  });

  it.each([
    ["without GOOGLE_CLIENT_ID", { GOOGLE_CLIENT_ID: undefined }, "is missing GOOGLE_CLIENT_ID"],
    ["with a blank GOOGLE_CLIENT_ID", { GOOGLE_CLIENT_ID: " " }, "is missing GOOGLE_CLIENT_ID"],
    ["without GOOGLE_CLIENT_SECRET", { GOOGLE_CLIENT_SECRET: undefined }, "is missing GOOGLE_CLIENT_SECRET"],
    ["with a blank GOOGLE_CLIENT_SECRET", { GOOGLE_CLIENT_SECRET: "" }, "is missing GOOGLE_CLIENT_SECRET"],
    ["without GMAIL_STORE_KEY", { GMAIL_STORE_KEY: undefined }, "is missing GMAIL_STORE_KEY"],
    ["with a blank GMAIL_STORE_KEY", { GMAIL_STORE_KEY: "  " }, "is missing GMAIL_STORE_KEY"],
    ["without the database", { DB: undefined }, "is missing DB"],
    ["with a GMAIL_STORE_KEY that is not base64", { GMAIL_STORE_KEY: "not-a-key" }, "has an unusable GMAIL_STORE_KEY"],
    ["with a GMAIL_STORE_KEY of 31 bytes", { GMAIL_STORE_KEY: btoa("a".repeat(31)) }, "has an unusable GMAIL_STORE_KEY"],
    [
      "without both GOOGLE_CLIENT_ID and the database",
      { GOOGLE_CLIENT_ID: undefined, DB: undefined },
      "is missing GOOGLE_CLIENT_ID",
    ],
  ])("answers 503 %s", async (_label, overrides: Bindings, detail) => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await connect(ORIGIN, fullEnv(overrides));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: `Server configuration ${detail}.` });
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(recorded.google).toHaveLength(0);
  });

  it("answers with Google's approval address carrying every field, without asking Google", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await connect();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { url: string };
    expect(Object.keys(body)).toEqual(["url"]);

    const url = new URL(body.url);
    expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect([...url.searchParams.keys()].sort()).toEqual(
      ["access_type", "client_id", "prompt", "redirect_uri", "response_type", "scope", "state"].sort(),
    );
    expect(url.searchParams.get("client_id")).toBe(SETTINGS.GOOGLE_CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/google/callback`);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe(`openid email ${SEND_SCOPE}`);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");

    const nonce = cookieNonce(response);
    const state = await checkState(await storeKeys(), url.searchParams.get("state") ?? "");
    expect(state).toEqual({ userId: USER_ID, nonceHash: await hashNonce(nonce), expiresAt: NOW_SECONDS + 600 });

    expect(recorded.supabase).toHaveLength(1);
    expect(recorded.list).toHaveLength(1);
    expect(recorded.google).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(0);
    expect(JSON.stringify(body)).not.toContain(SETTINGS.GOOGLE_CLIENT_SECRET);
  });

  it("uses the request's own origin for redirect_uri", async () => {
    fakeOutside({ supabase: SUPABASE_USER });
    const response = await connect(HTTPS_ORIGIN);
    const { url } = (await response.json()) as { url: string };
    expect(new URL(url).searchParams.get("redirect_uri")).toBe(`${HTTPS_ORIGIN}/api/google/callback`);
  });

  it("sets the state cookie with a 32-byte nonce, HttpOnly, SameSite=Lax, for /api/google, for 10 minutes", async () => {
    fakeOutside({ supabase: SUPABASE_USER });
    const response = await connect();
    expect(response.headers.get("Set-Cookie")).toMatch(
      /^qe_google_state=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/api\/google; Max-Age=600$/,
    );
  });

  it("adds Secure to the state cookie only for an https request", async () => {
    fakeOutside({ supabase: SUPABASE_USER });
    const response = await connect(HTTPS_ORIGIN);
    expect(response.headers.get("Set-Cookie")).toMatch(
      /^qe_google_state=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/api\/google; Max-Age=600; Secure$/,
    );
  });

  it("makes a new nonce and state each time", async () => {
    fakeOutside({ supabase: SUPABASE_USER });
    const first = await connect();
    const second = await connect();
    expect(cookieNonce(first)).not.toBe(cookieNonce(second));
    const firstUrl = ((await first.json()) as { url: string }).url;
    const secondUrl = ((await second.json()) as { url: string }).url;
    expect(new URL(firstUrl).searchParams.get("state")).not.toBe(new URL(secondUrl).searchParams.get("state"));
  });
});

describe("GET /api/google/callback: connected", () => {
  it("exchanges the code, stores the connection sealed, and sends the browser to /?gmail=connected", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    const state = await makeState();
    const recorded = fakeOutside({ google: tokenAnswer() });
    const response = await callback({ state, code: AUTH_CODE });
    await expectCallbackResult(response, "connected");

    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
    expect(recorded.google).toHaveLength(1);
    const exchange = recorded.google[0] as Request;
    expect(exchange.url).toBe("https://oauth2.googleapis.com/token");
    expect(exchange.method).toBe("POST");
    expect(exchange.headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(await readForm(exchange)).toEqual({
      code: AUTH_CODE,
      client_id: SETTINGS.GOOGLE_CLIENT_ID,
      client_secret: SETTINGS.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${ORIGIN}/api/google/callback`,
      grant_type: "authorization_code",
    });

    const row = await readConnection(USER_ID);
    expect(row).toMatchObject({
      user_id: USER_ID,
      google_email: CONNECTED_EMAIL,
      access_token_expires_at: NOW_SECONDS + 3599,
      scopes: GRANTED_SCOPES,
      connected_at: NOW_SECONDS,
      updated_at: NOW_SECONDS,
    });
    expect(await openStored(USER_ID, "refresh", row?.refresh_token_enc ?? null)).toBe(NEW_REFRESH_TOKEN);
    expect(await openStored(USER_ID, "access", row?.access_token_enc ?? null)).toBe(NEW_ACCESS_TOKEN);
    for (const value of Object.values(row ?? {})) {
      expect(String(value)).not.toContain(NEW_REFRESH_TOKEN);
      expect(String(value)).not.toContain(NEW_ACCESS_TOKEN);
    }
  });

  it("works through connect: the state and cookie connect hands out lead to a stored connection", async () => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER, google: tokenAnswer() });
    const started = await connect();
    const { url } = (await started.json()) as { url: string };
    const state = new URL(url).searchParams.get("state") ?? "";
    const response = await callback({ state, code: AUTH_CODE, scope: SEND_SCOPE }, { cookie: cookieNonce(started) });
    await expectCallbackResult(response, "connected");
    expect(recorded.google).toHaveLength(1);
    expect((await readConnection(USER_ID))?.google_email).toBe(CONNECTED_EMAIL);
  });

  it("adds Secure to the cleared cookie and keeps the https origin for an https request", async () => {
    const recorded = fakeOutside({ google: tokenAnswer() });
    const response = await callback({ state: await makeState(), code: AUTH_CODE }, { origin: HTTPS_ORIGIN });
    await expectCallbackResult(response, "connected", HTTPS_ORIGIN);
    const exchange = await readForm(recorded.google[0] as Request);
    expect(exchange.redirect_uri).toBe(`${HTTPS_ORIGIN}/api/google/callback`);
  });

  it("stores the end time in whole seconds when expires_in has a fraction", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    fakeOutside({ google: tokenAnswer({ expires_in: 3599.5 }) });
    const response = await callback({ state: await makeState(), code: AUTH_CODE });
    await expectCallbackResult(response, "connected");
    expect((await readConnection(USER_ID))?.access_token_expires_at).toBe(NOW_SECONDS + 3599);
  });

  it("stores under the user the state was made for, whoever else the request claims to be", async () => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER, google: tokenAnswer() });
    const state = await makeState({ userId: "user-a" });
    const response = await callback({ state, code: AUTH_CODE, user_id: USER_ID }, { headers: SIGNED_IN });
    await expectCallbackResult(response, "connected");
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
    expect(await readConnection("user-a")).not.toBeNull();
    expect(await readConnection(USER_ID)).toBeNull();
    expect(await countConnections()).toBe(1);
  });

  it("replaces an earlier connection on reconnecting, without asking Google to revoke anything", async () => {
    await seedConnection(USER_ID, { email: "old@example.com" });
    const recorded = fakeOutside({ google: tokenAnswer() });
    const response = await callback({ state: await makeState(), code: AUTH_CODE });
    await expectCallbackResult(response, "connected");
    expect(recorded.google.map((request) => request.url)).toEqual(["https://oauth2.googleapis.com/token"]);
    const row = await readConnection(USER_ID);
    expect(row?.google_email).toBe(CONNECTED_EMAIL);
    expect(await openStored(USER_ID, "refresh", row?.refresh_token_enc ?? null)).toBe(NEW_REFRESH_TOKEN);
    expect(await openStored(USER_ID, "access", row?.access_token_enc ?? null)).toBe(NEW_ACCESS_TOKEN);
    expect(await countConnections()).toBe(1);
  });
});

describe("GET /api/google/callback: cancelled, invalid, no_permission", () => {
  it("answers cancelled when the person said no at Google", async () => {
    const recorded = fakeOutside({ google: tokenAnswer() });
    const response = await callback({ state: await makeState(), error: "access_denied" });
    await expectCallbackResult(response, "cancelled");
    expect(recorded.google).toHaveLength(0);
    expect(await countConnections()).toBe(0);
  });

  it.each([
    ["there is no state", async () => ({ query: { code: AUTH_CODE } })],
    ["the state is empty", async () => ({ query: { state: "", code: AUTH_CODE } })],
    [
      "the state is correctly signed but longer than 2048 characters",
      async () => {
        const state = await makeState({ userId: "u".repeat(1500) });
        expect(state.length).toBeGreaterThan(2048);
        return { query: { state, code: AUTH_CODE } };
      },
    ],
    [
      "the state was changed",
      async () => {
        const state = await makeState();
        const changed = `${state.slice(0, 10)}${state[10] === "A" ? "B" : "A"}${state.slice(11)}`;
        return { query: { state: changed, code: AUTH_CODE } };
      },
    ],
    [
      "the state was made for the same user with another key",
      async () => ({ query: { state: await makeState({ keys: await storeKeys(OTHER_STORE_KEY) }), code: AUTH_CODE } }),
    ],
    ["there is no cookie", async () => ({ query: { state: await makeState(), code: AUTH_CODE }, cookie: null })],
    [
      "the cookie holds another nonce",
      async () => ({ query: { state: await makeState(), code: AUTH_CODE }, cookie: "another-nonce" }),
    ],
    ["the cookie is empty", async () => ({ query: { state: await makeState(), code: AUTH_CODE }, cookie: "" })],
    [
      "the state is bad and Google reports the person said no",
      async () => ({ query: { state: "bad.state", error: "access_denied" } }),
    ],
  ])("answers invalid, asking Google nothing, when %s", async (_label, build) => {
    const { query, cookie } = (await build()) as { query: Record<string, string>; cookie?: string | null };
    const recorded = fakeOutside({ google: tokenAnswer() });
    const response = await callback(query, { cookie });
    await expectCallbackResult(response, "invalid");
    expect(recorded.google).toHaveLength(0);
    expect(await countConnections()).toBe(0);
  });

  it("answers invalid once the state has ended, ten minutes after connect", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    const state = await makeState();
    vi.setSystemTime((NOW_SECONDS + 600) * 1000);
    const recorded = fakeOutside({ google: tokenAnswer() });
    const response = await callback({ state, code: AUTH_CODE });
    await expectCallbackResult(response, "invalid");
    expect(recorded.google).toHaveLength(0);
    expect(await countConnections()).toBe(0);
  });

  it.each([
    ["only openid and email", "openid https://www.googleapis.com/auth/userinfo.email"],
    ["a scope that only starts like the send scope", `openid ${SEND_SCOPE}.extra`],
  ])("answers no_permission and stores nothing when Google granted %s", async (_label, scope) => {
    const recorded = fakeOutside({ google: tokenAnswer({ scope }) });
    const response = await callback({ state: await makeState(), code: AUTH_CODE });
    await expectCallbackResult(response, "no_permission");
    expect(recorded.google).toHaveLength(1);
    expect(await countConnections()).toBe(0);
  });
});

describe("GET /api/google/callback: failed", () => {
  it.each([
    ["Google reports another error, even with a code", { error: "server_error", code: AUTH_CODE }],
    ["Google reports an empty error, even with a code", { error: "", code: AUTH_CODE }],
    ["there is no code", {}],
    ["the code is empty", { code: "" }],
    ["the code is longer than 4096 characters", { code: "a".repeat(4097) }],
  ])("answers failed, asking Google nothing, when %s", async (_label, query: Record<string, string>) => {
    const recorded = fakeOutside({ google: tokenAnswer() });
    const response = await callback({ state: await makeState(), ...query });
    await expectCallbackResult(response, "failed");
    expect(recorded.google).toHaveLength(0);
    expect(await countConnections()).toBe(0);
  });

  it.each([
    ["status 400", () => jsonReply({ error: "invalid_grant" }, 400)],
    ["status 500", () => jsonReply({ error: "backend_error" }, 500)],
    ["a network failure", new TypeError("Network connection lost")],
    ["a time-out", new DOMException("timed out", "TimeoutError")],
    ["200 with <html>", () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["200 with a JSON array", () => jsonReply([])],
    ["JSON without access_token", tokenAnswer({ access_token: undefined })],
    ["JSON without refresh_token", tokenAnswer({ refresh_token: undefined })],
    ["JSON without scope", tokenAnswer({ scope: undefined })],
    ["JSON without id_token", tokenAnswer({ id_token: undefined })],
    ["JSON without expires_in", tokenAnswer({ expires_in: undefined })],
    ["JSON with expires_in 0", tokenAnswer({ expires_in: 0 })],
    ['JSON with expires_in "3599"', tokenAnswer({ expires_in: "3599" })],
    ["JSON with an empty refresh_token", tokenAnswer({ refresh_token: "" })],
    ["an access_token with a line break", tokenAnswer({ access_token: "a\r\nX-Evil: 1" })],
    ["an access_token with a space", tokenAnswer({ access_token: "a b" })],
    ["a refresh_token with a line break", tokenAnswer({ refresh_token: "r\r\nX-Evil: 1" })],
    ["a refresh_token with a space", tokenAnswer({ refresh_token: "r b" })],
    ["an id_token without email", tokenAnswer({ id_token: idToken({ ...VERIFIED_CLAIMS, email: undefined }) })],
    ["an id_token with email_verified false", tokenAnswer({ id_token: idToken({ ...VERIFIED_CLAIMS, email_verified: false }) })],
    [
      'an id_token with email_verified "true"',
      tokenAnswer({ id_token: idToken({ ...VERIFIED_CLAIMS, email_verified: "true" }) }),
    ],
    [
      "an id_token with an email of 321 characters",
      tokenAnswer({ id_token: idToken({ ...VERIFIED_CLAIMS, email: `${"a".repeat(309)}@example.com` }) }),
    ],
    ["an id_token whose middle part is not base64url", tokenAnswer({ id_token: "aGVhZGVy.@@@.c2ln" })],
    ["an id_token whose middle part is not JSON", tokenAnswer({ id_token: `aGVhZGVy.${toBase64Url(encoder.encode("{"))}.c2ln` })],
    ["an id_token with no dots", tokenAnswer({ id_token: "not-a-token" })],
  ])("answers failed and stores nothing when the code exchange gets %s", async (_label, answer: FakeAnswer) => {
    const recorded = fakeOutside({ google: answer });
    const response = await callback({ state: await makeState(), code: AUTH_CODE });
    await expectCallbackResult(response, "failed");
    expect(recorded.google).toHaveLength(1);
    expect(await countConnections()).toBe(0);
  });

  it.each([
    ["without GOOGLE_CLIENT_ID", { GOOGLE_CLIENT_ID: undefined }],
    ["without GOOGLE_CLIENT_SECRET", { GOOGLE_CLIENT_SECRET: undefined }],
    ["without the database", { DB: undefined }],
    ["with an unusable GMAIL_STORE_KEY", { GMAIL_STORE_KEY: "not-a-key" }],
  ])("answers failed, asking Google nothing, %s", async (_label, overrides: Bindings) => {
    const recorded = fakeOutside({ google: tokenAnswer() });
    const response = await callback({ state: await makeState(), code: AUTH_CODE }, { settings: fullEnv(overrides) });
    await expectCallbackResult(response, "failed");
    expect(recorded.google).toHaveLength(0);
    expect(await countConnections()).toBe(0);
  });

  it("answers failed when the connection cannot be stored", async () => {
    // A database that fails on every query.
    const brokenDb = {
      prepare: () => {
        throw new Error("D1 is unavailable");
      },
    } as unknown as D1Database;
    fakeOutside({ google: tokenAnswer() });
    const response = await callback({ state: await makeState(), code: AUTH_CODE }, { settings: fullEnv({ DB: brokenDb }) });
    await expectCallbackResult(response, "failed");
  });
});

describe("GET /api/google/status", () => {
  it("answers 401 without asking Supabase when the caller is not signed in", async () => {
    const recorded = fakeOutside({});
    const response = await getStatus(fullEnv(), {});
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: TOKEN_REQUIRED });
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
  });

  it("answers 403 not_listed without the connection when the caller is not on the list", async () => {
    await seedConnection(USER_ID);
    fakeOutside({ supabase: SUPABASE_USER, list: NOT_LISTED });
    const response = await getStatus();
    expect(response.status).toBe(403);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual(NOT_LISTED_REPLY);
    expect(body).not.toHaveProperty("connected");
  });

  it("answers not connected when the caller has no stored connection", async () => {
    await seedConnection("user-2");
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await getStatus();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: false, email: null });
    expect(recorded.google).toHaveLength(0);
  });

  it("answers connected with the Gmail address, without asking Google", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await getStatus();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: true, email: GOOGLE_EMAIL });
    expect(recorded.google).toHaveLength(0);
  });

  it.each([
    ["without GOOGLE_CLIENT_SECRET", { GOOGLE_CLIENT_SECRET: undefined }, "is missing GOOGLE_CLIENT_SECRET"],
    ["without the database", { DB: undefined }, "is missing DB"],
    ["with an unusable GMAIL_STORE_KEY", { GMAIL_STORE_KEY: "not-a-key" }, "has an unusable GMAIL_STORE_KEY"],
  ])("answers 503 %s", async (_label, overrides: Bindings, detail) => {
    fakeOutside({ supabase: SUPABASE_USER });
    const response = await getStatus(fullEnv(overrides));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: `Server configuration ${detail}.` });
  });
});

describe("POST /api/google/disconnect", () => {
  it("answers 401 and keeps the connection when the caller is not signed in", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({});
    const response = await disconnect(fullEnv(), {});
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: TOKEN_REQUIRED });
    expect(recorded.google).toHaveLength(0);
    expect(await readConnection(USER_ID)).not.toBeNull();
  });

  it("answers 403 not_listed and keeps the connection without asking Google when the caller is not listed", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({
      supabase: SUPABASE_USER,
      list: NOT_LISTED,
      google: () => new Response("", { status: 200 }),
    });
    const response = await disconnect();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(NOT_LISTED_REPLY);
    expect(await countConnections()).toBe(1);
    expect(recorded.google).toHaveLength(0);
  });

  it("answers disconnected, not revoked, without asking Google when there is no stored connection", async () => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER, google: () => new Response("", { status: 200 }) });
    const response = await disconnect();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ disconnected: true, revoked: false });
    expect(recorded.google).toHaveLength(0);
  });

  it("revokes the stored permission at Google, deletes it, and answers revoked", async () => {
    await seedConnection(USER_ID);
    await seedConnection("user-2");
    const recorded = fakeOutside({ supabase: SUPABASE_USER, google: () => new Response("", { status: 200 }) });
    const response = await disconnect();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ disconnected: true, revoked: true });

    expect(recorded.google).toHaveLength(1);
    const revoke = recorded.google[0] as Request;
    expect(revoke.url).toBe("https://oauth2.googleapis.com/revoke");
    expect(revoke.method).toBe("POST");
    expect(revoke.headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(await readForm(revoke)).toEqual({ token: GOOGLE_REFRESH_TOKEN });

    expect(await readConnection(USER_ID)).toBeNull();
    expect(await readConnection("user-2")).not.toBeNull();
  });

  it.each([
    ["status 400", () => jsonReply({ error: "invalid_token" }, 400)],
    ["status 500", () => jsonReply({ error: "backend_error" }, 500)],
    ["a network failure", new TypeError("Network connection lost")],
    ["a time-out", new DOMException("timed out", "TimeoutError")],
  ])("deletes the stored connection and answers not revoked when Google answers %s", async (_label, answer) => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, google: answer });
    const response = await disconnect();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ disconnected: true, revoked: false });
    expect(recorded.google).toHaveLength(1);
    expect(await readConnection(USER_ID)).toBeNull();
  });

  it("deletes a stored permission that does not open, without asking Google", async () => {
    await seedConnection(USER_ID, { keys: await storeKeys(OTHER_STORE_KEY) });
    const recorded = fakeOutside({ supabase: SUPABASE_USER, google: () => new Response("", { status: 200 }) });
    const response = await disconnect();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ disconnected: true, revoked: false });
    expect(recorded.google).toHaveLength(0);
    expect(await readConnection(USER_ID)).toBeNull();
  });

  it.each([
    ["without GOOGLE_CLIENT_ID", { GOOGLE_CLIENT_ID: undefined }, "is missing GOOGLE_CLIENT_ID"],
    ["without the database", { DB: undefined }, "is missing DB"],
    ["with an unusable GMAIL_STORE_KEY", { GMAIL_STORE_KEY: "not-a-key" }, "has an unusable GMAIL_STORE_KEY"],
  ])("answers 503 %s and keeps the connection", async (_label, overrides: Bindings, detail) => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, google: () => new Response("", { status: 200 }) });
    const response = await disconnect(fullEnv(overrides));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: `Server configuration ${detail}.` });
    expect(recorded.google).toHaveLength(0);
    expect(await readConnection(USER_ID)).not.toBeNull();
  });
});
