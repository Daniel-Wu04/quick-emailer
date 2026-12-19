// Checks the email Gmail is given (buildRawMessage) and POST /api/gmail/messages: request checks, the access token
// taken from the stored Gmail permission (renewed at Google when needed), and Gmail outcomes.
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/worker/index";
import type { Bindings } from "../src/worker/auth";
import { sealValue } from "../src/worker/crypto";
import { buildRawMessage } from "../src/worker/gmail";
import {
  type FakeAnswer,
  GOOGLE_REFRESH_TOKEN,
  GOOGLE_TOKEN,
  NOT_LISTED,
  SEND_SCOPE,
  SETTINGS,
  SUPABASE_TOKEN,
  USER_ID,
  clearConnections,
  decodeEncodedWords,
  decodeRaw,
  fakeOutside,
  fullEnv,
  headerValue,
  jsonReply,
  openStored,
  readConnection,
  readForm,
  seedConnection,
  storeKeys,
} from "./helpers";

const MESSAGES_PATH = "/api/gmail/messages";
const VALID_REQUEST = { to: "person@example.com", subject: "Hello", body: "Hi there" };
const SUPABASE_USER = () => jsonReply({ id: USER_ID, email: "person@example.com" });
const GMAIL_SENT = () => jsonReply({ id: "m1", threadId: "t1", labelIds: ["SENT"] });
const GMAIL_DENIED = () => jsonReply({ error: "denied" }, 401);
const RENEWED_TOKEN = "google.token-2";
const GOOGLE_RENEWED = () =>
  jsonReply({ access_token: RENEWED_TOKEN, expires_in: 3599, scope: SEND_SCOPE, token_type: "Bearer" });
const GOOGLE_INVALID_GRANT = () =>
  jsonReply({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
// A fixed moment, so stored end times can be checked exactly.
const NOW_SECONDS = 1_800_000_000;
const OTHER_STORE_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, () => 7)));

const INVALID_REQUEST = "The request must be JSON with to, subject and body.";
const RECIPIENT_INVALID = "A valid recipient email address is required.";
const SUBJECT_LENGTH = "A subject of 1 to 998 characters is required.";
const SUBJECT_LINE_BREAK = "The subject cannot contain line breaks.";
const BODY_REQUIRED = "A message body is required.";
const BODY_TOO_LONG = "The message body is too long (100,000 characters at most).";
const NOT_CONNECTED_REPLY = {
  detail: "Gmail is not connected for this account. Connect Gmail on the Account page.",
  code: "gmail_not_connected",
};
const ACCESS_ENDED_REPLY = {
  detail: "Gmail access for this account has ended. Connect Gmail again on the Account page.",
  code: "gmail_not_connected",
};
const NOT_LISTED_REPLY = { detail: "This account does not have access to Quick Emailer.", code: "not_listed" };
const LIST_UNCHECKED = "The access list could not be checked. Try again.";
const RENEWAL_FAILED = "Google could not renew Gmail access. Try again.";
const GMAIL_UNAUTHORIZED = "Gmail authorization is invalid or lacks gmail.send permission.";
const GMAIL_FAILED = "Gmail could not send the message.";
const GMAIL_REPLY_UNREADABLE =
  "Gmail accepted the message but its reply could not be read. Check your Sent folder before sending again.";

const SIGNED_IN = { Authorization: `Bearer ${SUPABASE_TOKEN}` };

function postMessage(body: string, headers: Record<string, string> = SIGNED_IN, settings: Bindings = fullEnv()) {
  return app.request(MESSAGES_PATH, { method: "POST", headers, body }, settings);
}

function postJson(value: unknown, settings: Bindings = fullEnv()) {
  return postMessage(JSON.stringify(value), SIGNED_IN, settings);
}

// Answers each request with the next answer in the list, repeating the last one.
function inTurn(...answers: (() => Response)[]): () => Response {
  let next = 0;
  return () => {
    const answer = answers[Math.min(next, answers.length - 1)] as () => Response;
    next += 1;
    return answer();
  };
}

function isAsciiLine(line: string): boolean {
  return /^[\x20-\x7e]*$/.test(line);
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await clearConnections();
});

describe("buildRawMessage", () => {
  it("builds the exact message for a short plain email", () => {
    const raw = buildRawMessage("person@example.com", "Hello", "Hi there");
    const text = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(text).toBe(
      "To: person@example.com\r\nSubject: Hello\r\nMIME-Version: 1.0\r\n" +
        'Content-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\nSGkgdGhlcmU=\r\n',
    );
  });

  it("returns padded base64url", () => {
    const raw = buildRawMessage("person@example.com", "Héllo 你好 🎉", "Body with ünïcödé and more text?>>");
    expect(raw).toMatch(/^[A-Za-z0-9_-]+={0,2}$/);
    expect(raw.length % 4).toBe(0);
  });

  it("writes a 69-character ASCII subject as it is on one line", () => {
    const subject = "s".repeat(69);
    const message = decodeRaw(buildRawMessage("person@example.com", subject, "Hi"));
    expect(message.headerLines).toContain(`Subject: ${subject}`);
    expect(headerValue(message, "Subject")).toBe(subject);
  });

  it("writes a 70-character ASCII subject as encoded-words that decode back", () => {
    const subject = "s".repeat(70);
    const message = decodeRaw(buildRawMessage("person@example.com", subject, "Hi"));
    const value = headerValue(message, "Subject");
    expect(value.startsWith("=?UTF-8?B?")).toBe(true);
    expect(decodeEncodedWords(value)).toBe(subject);
  });

  it("encodes a subject with accents, Chinese and an emoji in short ASCII header lines", () => {
    const subject = "Héllo 你好 🎉";
    const message = decodeRaw(buildRawMessage("person@example.com", subject, "Hi"));
    for (const line of message.headerLines) {
      expect(isAsciiLine(line)).toBe(true);
      expect(line.length).toBeLessThanOrEqual(76);
    }
    expect(decodeEncodedWords(headerValue(message, "Subject"))).toBe(subject);
  });

  it("splits a 998-character Chinese subject into words that each decode as valid UTF-8", () => {
    const subject = "你".repeat(998);
    const message = decodeRaw(buildRawMessage("person@example.com", subject, "Hi"));
    for (const line of message.headerLines) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
    const words = headerValue(message, "Subject").split(" ");
    expect(words.length).toBeGreaterThan(1);
    const decoded = words.map((word) => decodeEncodedWords(word));
    expect(decoded.join("")).toBe(subject);
  });

  it("keeps a tab in the subject out of the header section", () => {
    const message = decodeRaw(buildRawMessage("person@example.com", "a\tb", "Hi"));
    expect(message.headerLines.join("\r\n")).not.toContain("\t");
    expect(decodeEncodedWords(headerValue(message, "Subject"))).toBe("a\tb");
  });

  it("turns every kind of line break in the body into CRLF", () => {
    const message = decodeRaw(buildRawMessage("person@example.com", "Hello", "línea 1\nline 2\rline 3\r\nend"));
    expect(message.body).toBe("línea 1\r\nline 2\r\nline 3\r\nend");
    for (const line of message.bodyLines) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
  });

  it("keeps header-like text in the body out of the header section", () => {
    const body = "x\r\n.\r\nBcc: evil@example.com\r\n\r\nSubject: other";
    const message = decodeRaw(buildRawMessage("person@example.com", "Hello", body));
    expect(message.headers.map((field) => field.slice(0, field.indexOf(":")))).toEqual([
      "To",
      "Subject",
      "MIME-Version",
      "Content-Type",
      "Content-Transfer-Encoding",
    ]);
    expect(message.body).toBe(body);
  });

  it("builds a body of 100,000 accented characters and decodes it back", () => {
    const body = "é".repeat(100_000);
    const message = decodeRaw(buildRawMessage("person@example.com", "Hello", body));
    expect(message.body).toBe(body);
    for (const line of message.bodyLines) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
  });
});

describe("POST /api/gmail/messages: checks before sending", () => {
  it("checks sign-in before reading the body", async () => {
    const recorded = fakeOutside({});
    const response = await postMessage("{", {});
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: "A Supabase access token is required." });
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.list).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(0);
    expect(recorded.google).toHaveLength(0);
  });

  it("answers 409 not-connected without asking Gmail or Google when the caller has no stored connection", async () => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(NOT_CONNECTED_REPLY);
    expect(recorded.supabase).toHaveLength(1);
    expect(recorded.list).toHaveLength(1);
    expect(recorded.gmail).toHaveLength(0);
    expect(recorded.google).toHaveLength(0);
  });

  it("answers 403 not_listed and sends nothing when the caller is not on the list", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({
      supabase: SUPABASE_USER,
      list: NOT_LISTED,
      gmail: GMAIL_SENT,
      google: GOOGLE_RENEWED,
    });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(NOT_LISTED_REPLY);
    expect(recorded.gmail).toHaveLength(0);
    expect(recorded.google).toHaveLength(0);
  });

  it("answers 503 could-not-check and sends nothing when the list has no usable answer", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({
      supabase: SUPABASE_USER,
      list: () => jsonReply({ message: "error" }, 500),
      gmail: GMAIL_SENT,
      google: GOOGLE_RENEWED,
    });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: LIST_UNCHECKED });
    expect(recorded.gmail).toHaveLength(0);
    expect(recorded.google).toHaveLength(0);
  });

  it.each(["{", "[]", '"text"', "null", "7"])("answers 422 for the body %j", async (body) => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await postMessage(body);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ detail: INVALID_REQUEST });
    expect(recorded.gmail).toHaveLength(0);
  });

  it.each([
    ["missing", undefined],
    ["7", 7],
    ['""', ""],
    ['"ab"', "ab"],
    ['"a@b"', "a@b"],
    ['"a b@c.com"', "a b@c.com"],
    ["a CRLF and a Bcc line", "a@b.com\r\nBcc: evil@example.com"],
    ["an LF and a Bcc line", "a@b.com\nBcc: evil@example.com"],
    ['"a,b@c.com"', "a,b@c.com"],
    ['"<a@b.com>"', "<a@b.com>"],
    ["a display name", '"x" <a@b.com>'],
    ['"a@b.com;c@d.com"', "a@b.com;c@d.com"],
    ['"ü@b.com"', "ü@b.com"],
    ["a NUL character", "a\u0000@b.com"],
    ["321 characters long", `${"a".repeat(321 - "@example.com".length)}@example.com`],
  ])("answers 422 for the recipient %s", async (_label, to) => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await postJson({ ...VALID_REQUEST, to });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ detail: RECIPIENT_INVALID });
    expect(recorded.gmail).toHaveLength(0);
  });

  it("sends to the trimmed recipient", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT });
    const response = await postJson({ ...VALID_REQUEST, to: "  person@example.com  " });
    expect(response.status).toBe(201);
    const { raw } = (await (recorded.gmail[0] as Request).json()) as { raw: string };
    expect(decodeRaw(raw).headerLines).toContain("To: person@example.com");
  });

  it.each([
    ["missing", undefined, SUBJECT_LENGTH],
    ["7", 7, SUBJECT_LENGTH],
    ['""', "", SUBJECT_LENGTH],
    ["999 characters long", "a".repeat(999), SUBJECT_LENGTH],
    ["with a CRLF and a Bcc line", "Hi\r\nBcc: evil@example.com", SUBJECT_LINE_BREAK],
    ["with an LF", "Hi\nthere", SUBJECT_LINE_BREAK],
    ["with a CR", "Hi\rthere", SUBJECT_LINE_BREAK],
  ])("answers 422 for the subject %s", async (_label, subject, detail) => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await postJson({ ...VALID_REQUEST, subject });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ detail });
    expect(recorded.gmail).toHaveLength(0);
  });

  it.each([
    ["missing", undefined, BODY_REQUIRED],
    ["7", 7, BODY_REQUIRED],
    ['""', "", BODY_REQUIRED],
    ["100,001 characters long", "a".repeat(100_001), BODY_TOO_LONG],
  ])("answers 422 for the body field %s", async (_label, body, detail) => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await postJson({ ...VALID_REQUEST, body });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ detail });
    expect(recorded.gmail).toHaveLength(0);
  });

  it.each([
    ["without GOOGLE_CLIENT_ID", { GOOGLE_CLIENT_ID: undefined }, "is missing GOOGLE_CLIENT_ID"],
    ["with a blank GOOGLE_CLIENT_ID", { GOOGLE_CLIENT_ID: "  " }, "is missing GOOGLE_CLIENT_ID"],
    ["without GOOGLE_CLIENT_SECRET", { GOOGLE_CLIENT_SECRET: undefined }, "is missing GOOGLE_CLIENT_SECRET"],
    ["without GMAIL_STORE_KEY", { GMAIL_STORE_KEY: undefined }, "is missing GMAIL_STORE_KEY"],
    ["without the database", { DB: undefined }, "is missing DB"],
    ["with a GMAIL_STORE_KEY of 16 bytes", { GMAIL_STORE_KEY: btoa("a".repeat(16)) }, "has an unusable GMAIL_STORE_KEY"],
  ])("answers 503 %s, asking neither Gmail nor Google", async (_label, overrides: Bindings, detail) => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT, google: GOOGLE_RENEWED });
    const response = await postJson(VALID_REQUEST, fullEnv(overrides));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: `Server configuration ${detail}.` });
    expect(recorded.gmail).toHaveLength(0);
    expect(recorded.google).toHaveLength(0);
  });

  it("checks the body before the Google settings", async () => {
    fakeOutside({ supabase: SUPABASE_USER });
    const response = await postJson({ ...VALID_REQUEST, to: "a@b" }, fullEnv({ GOOGLE_CLIENT_ID: undefined }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ detail: RECIPIENT_INVALID });
  });
});

describe("POST /api/gmail/messages: sending to Gmail", () => {
  it("sends one request to Gmail with the stored token and answers 201 with the sent message", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "m1", thread_id: "t1", label_ids: ["SENT"] });
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    expect(recorded.google).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(1);
    const request = recorded.gmail[0] as Request;
    expect(request.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    expect(request.method).toBe("POST");
    expect(request.headers.get("Authorization")).toBe(`Bearer ${GOOGLE_TOKEN}`);
    expect(request.headers.get("Content-Type")?.startsWith("application/json")).toBe(true);
    const sent = (await request.json()) as Record<string, unknown>;
    expect(Object.keys(sent)).toEqual(["raw"]);
    const message = decodeRaw(sent.raw as string);
    expect(headerValue(message, "To")).toBe("person@example.com");
    expect(headerValue(message, "Subject")).toBe("Hello");
  });

  it("answers null thread_id and empty label_ids when Gmail leaves them out", async () => {
    await seedConnection(USER_ID);
    fakeOutside({ supabase: SUPABASE_USER, gmail: () => jsonReply({ id: "m1" }) });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "m1", thread_id: null, label_ids: [] });
  });

  it("answers 401 after renewing once and trying Gmail again when Gmail answers 401 to both tokens", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_DENIED, google: GOOGLE_RENEWED });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: GMAIL_UNAUTHORIZED });
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(recorded.google).toHaveLength(1);
    expect(recorded.gmail).toHaveLength(2);
    expect((recorded.gmail[0] as Request).headers.get("Authorization")).toBe(`Bearer ${GOOGLE_TOKEN}`);
    expect((recorded.gmail[1] as Request).headers.get("Authorization")).toBe(`Bearer ${RENEWED_TOKEN}`);
  });

  it("answers 401 after one request when Gmail answers 403", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({
      supabase: SUPABASE_USER,
      gmail: () => jsonReply({ error: "denied" }, 403),
      google: GOOGLE_RENEWED,
    });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: GMAIL_UNAUTHORIZED });
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(recorded.gmail).toHaveLength(1);
    expect(recorded.google).toHaveLength(0);
  });

  it("answers 401 without a second try when Gmail answers 401 to a token just renewed", async () => {
    await seedConnection(USER_ID, { accessToken: null, accessTokenExpiresAt: null });
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_DENIED, google: GOOGLE_RENEWED });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: GMAIL_UNAUTHORIZED });
    expect(recorded.google).toHaveLength(1);
    expect(recorded.gmail).toHaveLength(1);
    expect((recorded.gmail[0] as Request).headers.get("Authorization")).toBe(`Bearer ${RENEWED_TOKEN}`);
  });

  it.each([
    ["status 400", () => jsonReply({ error: "bad" }, 400)],
    ["status 429", () => jsonReply({ error: "slow down" }, 429)],
    ["status 500", () => jsonReply({ error: "broken" }, 500)],
    ["a network failure", new TypeError("Network connection lost")],
    ["a time-out", new DOMException("timed out", "TimeoutError")],
  ])("answers 502 could-not-send on %s", async (_label, answer: FakeAnswer) => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: answer });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ detail: GMAIL_FAILED });
    expect(recorded.gmail).toHaveLength(1);
  });

  it.each([
    ["<html>", () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["{}", () => jsonReply({})],
  ])("answers 502 check-your-Sent-folder when Gmail answers 200 with %s", async (_label, answer) => {
    await seedConnection(USER_ID);
    fakeOutside({ supabase: SUPABASE_USER, gmail: answer });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ detail: GMAIL_REPLY_UNREADABLE });
  });

  it.each([
    ["status 401", () => jsonReply({ error: "denied" }, 401)],
    ["status 403", () => jsonReply({ error: "denied" }, 403)],
    ["status 400", () => jsonReply({ error: "bad" }, 400)],
    ["status 429", () => jsonReply({ error: "slow down" }, 429)],
    ["status 500", () => jsonReply({ error: "broken" }, 500)],
    ["a network failure", new TypeError("Network connection lost")],
    ["a time-out", new DOMException("timed out", "TimeoutError")],
    ["200 with <html>", () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["200 with {}", () => jsonReply({})],
  ])("does not echo any token or the client secret when Gmail answers %s", async (_label, answer: FakeAnswer) => {
    await seedConnection(USER_ID);
    fakeOutside({ supabase: SUPABASE_USER, gmail: answer, google: GOOGLE_RENEWED });
    const response = await postJson(VALID_REQUEST);
    expect(response.ok).toBe(false);
    const text = await response.text();
    expect(text).not.toContain(GOOGLE_TOKEN);
    expect(text).not.toContain(RENEWED_TOKEN);
    expect(text).not.toContain(SUPABASE_TOKEN);
    expect(text).not.toContain(GOOGLE_REFRESH_TOKEN);
    expect(text).not.toContain(SETTINGS.GOOGLE_CLIENT_SECRET);
  });
});

describe("POST /api/gmail/messages: the stored Gmail permission", () => {
  it("uses a stored token with 61 seconds left without asking Google", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    await seedConnection(USER_ID, { accessTokenExpiresAt: NOW_SECONDS + 61 });
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT, google: GOOGLE_RENEWED });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(201);
    expect(recorded.google).toHaveLength(0);
    expect((recorded.gmail[0] as Request).headers.get("Authorization")).toBe(`Bearer ${GOOGLE_TOKEN}`);
  });

  it.each([
    ["has ended", { accessTokenExpiresAt: NOW_SECONDS - 10 }],
    ["has only 60 seconds left", { accessTokenExpiresAt: NOW_SECONDS + 60 }],
    ["is not stored", { accessToken: null, accessTokenExpiresAt: null }],
    ["does not open", { accessTokenEnc: "v1.not.sealed" }],
  ])("renews the access token at Google before sending when the stored one %s", async (_label, seed) => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    await seedConnection(USER_ID, seed);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT, google: GOOGLE_RENEWED });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(201);

    expect(recorded.google).toHaveLength(1);
    const renewal = recorded.google[0] as Request;
    expect(renewal.url).toBe("https://oauth2.googleapis.com/token");
    expect(renewal.method).toBe("POST");
    expect(renewal.headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(await readForm(renewal)).toEqual({
      client_id: SETTINGS.GOOGLE_CLIENT_ID,
      client_secret: SETTINGS.GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    });

    expect(recorded.gmail).toHaveLength(1);
    expect((recorded.gmail[0] as Request).headers.get("Authorization")).toBe(`Bearer ${RENEWED_TOKEN}`);

    const row = await readConnection(USER_ID);
    expect(row).not.toBeNull();
    expect(await openStored(USER_ID, "access", row?.access_token_enc ?? null)).toBe(RENEWED_TOKEN);
    expect(row?.access_token_expires_at).toBe(NOW_SECONDS + 3599);
    expect(row?.updated_at).toBe(NOW_SECONDS);
    expect(await openStored(USER_ID, "refresh", row?.refresh_token_enc ?? null)).toBe(GOOGLE_REFRESH_TOKEN);
  });

  it("answers 409 ended and deletes the stored connection when Google answers invalid_grant", async () => {
    await seedConnection(USER_ID, { accessToken: null, accessTokenExpiresAt: null });
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT, google: GOOGLE_INVALID_GRANT });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(ACCESS_ENDED_REPLY);
    expect(recorded.google).toHaveLength(1);
    expect(recorded.gmail).toHaveLength(0);
    expect(await readConnection(USER_ID)).toBeNull();
  });

  it.each([
    ["sealed with another key", async () => ({ keys: await storeKeys(OTHER_STORE_KEY) })],
    [
      "sealed for another user",
      async () => ({ refreshTokenEnc: await sealValue(await storeKeys(), "user-2", "refresh", GOOGLE_REFRESH_TOKEN) }),
    ],
    [
      "sealed as an access token",
      async () => ({ refreshTokenEnc: await sealValue(await storeKeys(), USER_ID, "access", GOOGLE_REFRESH_TOKEN) }),
    ],
    ["not sealed text", async () => ({ refreshTokenEnc: GOOGLE_REFRESH_TOKEN })],
  ])("answers 409 ended and deletes the stored connection when its permission is %s", async (_label, seed) => {
    await seedConnection(USER_ID, await seed());
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT, google: GOOGLE_RENEWED });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(ACCESS_ENDED_REPLY);
    expect(recorded.google).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(0);
    expect(await readConnection(USER_ID)).toBeNull();
  });

  it.each([
    ["status 500", () => jsonReply({ error: "backend_error" }, 500)],
    ["status 400 with another error", () => jsonReply({ error: "invalid_client" }, 400)],
    ["a network failure", new TypeError("Network connection lost")],
    ["a time-out", new DOMException("timed out", "TimeoutError")],
    ["200 with <html>", () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["200 without access_token", () => jsonReply({ expires_in: 3599 })],
    ["200 with expires_in 0", () => jsonReply({ access_token: RENEWED_TOKEN, expires_in: 0 })],
    ['200 with expires_in "3599"', () => jsonReply({ access_token: RENEWED_TOKEN, expires_in: "3599" })],
    ["200 with a line break in access_token", () => jsonReply({ access_token: "a\r\nX-Evil: 1", expires_in: 3599 })],
    ["200 with a space in access_token", () => jsonReply({ access_token: "a b", expires_in: 3599 })],
  ])("answers 502 renewal-failed and keeps the stored connection when Google answers %s", async (_label, answer) => {
    await seedConnection(USER_ID, { accessToken: null, accessTokenExpiresAt: null });
    const before = await readConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT, google: answer });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ detail: RENEWAL_FAILED });
    expect(recorded.google).toHaveLength(1);
    expect(recorded.gmail).toHaveLength(0);
    expect(await readConnection(USER_ID)).toEqual(before);
  });

  it("sends again with a renewed token and answers 201 when Gmail answers 401 to the stored token", async () => {
    vi.setSystemTime(NOW_SECONDS * 1000);
    await seedConnection(USER_ID);
    const recorded = fakeOutside({
      supabase: SUPABASE_USER,
      gmail: inTurn(GMAIL_DENIED, GMAIL_SENT),
      google: GOOGLE_RENEWED,
    });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "m1", thread_id: "t1", label_ids: ["SENT"] });
    expect(recorded.google).toHaveLength(1);
    expect(recorded.gmail).toHaveLength(2);
    expect((recorded.gmail[0] as Request).headers.get("Authorization")).toBe(`Bearer ${GOOGLE_TOKEN}`);
    expect((recorded.gmail[1] as Request).headers.get("Authorization")).toBe(`Bearer ${RENEWED_TOKEN}`);
    const row = await readConnection(USER_ID);
    expect(await openStored(USER_ID, "access", row?.access_token_enc ?? null)).toBe(RENEWED_TOKEN);
    expect(row?.access_token_expires_at).toBe(NOW_SECONDS + 3599);
  });

  it("answers 409 ended when Gmail answers 401 to the stored token and Google then answers invalid_grant", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_DENIED, google: GOOGLE_INVALID_GRANT });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(ACCESS_ENDED_REPLY);
    expect(recorded.gmail).toHaveLength(1);
    expect(recorded.google).toHaveLength(1);
    expect(await readConnection(USER_ID)).toBeNull();
  });

  it("answers 502 renewal-failed when Gmail answers 401 to the stored token and Google then fails", async () => {
    await seedConnection(USER_ID);
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_DENIED, google: new TypeError("lost") });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ detail: RENEWAL_FAILED });
    expect(recorded.gmail).toHaveLength(1);
    expect(recorded.google).toHaveLength(1);
    expect(await readConnection(USER_ID)).not.toBeNull();
  });

  it("answers 502 could-not-send when the second try at Gmail fails on the network", async () => {
    await seedConnection(USER_ID);
    let gmailCalls = 0;
    const recorded = fakeOutside({
      supabase: SUPABASE_USER,
      gmail: () => {
        gmailCalls += 1;
        if (gmailCalls === 1) return jsonReply({ error: "denied" }, 401);
        throw new TypeError("Network connection lost");
      },
      google: GOOGLE_RENEWED,
    });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ detail: GMAIL_FAILED });
    expect(recorded.gmail).toHaveLength(2);
  });
});
