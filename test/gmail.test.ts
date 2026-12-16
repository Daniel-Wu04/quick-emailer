// Checks the email Gmail is given (buildRawMessage) and POST /api/gmail/messages: request checks and Gmail outcomes.
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/worker/index";
import { buildRawMessage } from "../src/worker/gmail";
import {
  type FakeAnswer,
  GOOGLE_TOKEN,
  SETTINGS,
  SUPABASE_TOKEN,
  decodeEncodedWords,
  decodeRaw,
  fakeOutside,
  headerValue,
  jsonReply,
} from "./helpers";

const MESSAGES_PATH = "/api/gmail/messages";
const VALID_REQUEST = { to: "person@example.com", subject: "Hello", body: "Hi there" };
const SUPABASE_USER = () => jsonReply({ id: "user-1", email: "person@example.com" });
const GMAIL_SENT = () => jsonReply({ id: "m1", threadId: "t1", labelIds: ["SENT"] });

const INVALID_REQUEST = "The request must be JSON with to, subject and body.";
const RECIPIENT_INVALID = "A valid recipient email address is required.";
const SUBJECT_LENGTH = "A subject of 1 to 998 characters is required.";
const SUBJECT_LINE_BREAK = "The subject cannot contain line breaks.";
const BODY_REQUIRED = "A message body is required.";
const BODY_TOO_LONG = "The message body is too long (100,000 characters at most).";
const GOOGLE_TOKEN_MISSING = "The Google provider token is missing. Sign out and sign in with Google again.";
const GMAIL_UNAUTHORIZED = "Gmail authorization is invalid or lacks gmail.send permission.";
const GMAIL_FAILED = "Gmail could not send the message.";
const GMAIL_REPLY_UNREADABLE =
  "Gmail accepted the message but its reply could not be read. Check your Sent folder before sending again.";

const SIGNED_IN = { Authorization: `Bearer ${SUPABASE_TOKEN}`, "X-Google-Access-Token": GOOGLE_TOKEN };

function postMessage(body: string, headers: Record<string, string> = SIGNED_IN) {
  return app.request(MESSAGES_PATH, { method: "POST", headers, body }, SETTINGS);
}

function postJson(value: unknown) {
  return postMessage(JSON.stringify(value));
}

function isAsciiLine(line: string): boolean {
  return /^[\x20-\x7e]*$/.test(line);
}

afterEach(() => {
  vi.restoreAllMocks();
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
    const response = await postMessage("{", { "X-Google-Access-Token": GOOGLE_TOKEN });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: "A Supabase access token is required." });
    expect(recorded.supabase).toHaveLength(0);
    expect(recorded.gmail).toHaveLength(0);
  });

  it.each([
    ["missing", { Authorization: `Bearer ${SUPABASE_TOKEN}` }],
    ["unusable", { Authorization: `Bearer ${SUPABASE_TOKEN}`, "X-Google-Access-Token": "a b" }],
  ])("answers 401 when the Google token is %s", async (_label, headers) => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER });
    const response = await postMessage(JSON.stringify(VALID_REQUEST), headers);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: GOOGLE_TOKEN_MISSING });
    expect(recorded.supabase).toHaveLength(1);
    expect(recorded.gmail).toHaveLength(0);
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
});

describe("POST /api/gmail/messages: sending to Gmail", () => {
  it("sends one request to Gmail and answers 201 with the sent message", async () => {
    const recorded = fakeOutside({ supabase: SUPABASE_USER, gmail: GMAIL_SENT });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "m1", thread_id: "t1", label_ids: ["SENT"] });
    expect(response.headers.get("Cache-Control")).toBe("no-store");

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
    fakeOutside({ supabase: SUPABASE_USER, gmail: () => jsonReply({ id: "m1" }) });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "m1", thread_id: null, label_ids: [] });
  });

  it.each([401, 403])("answers 401 without asking for a bearer token when Gmail answers %i", async (status) => {
    fakeOutside({ supabase: SUPABASE_USER, gmail: () => jsonReply({ error: "denied" }, status) });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: GMAIL_UNAUTHORIZED });
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
  });

  it.each([
    ["status 400", () => jsonReply({ error: "bad" }, 400)],
    ["status 429", () => jsonReply({ error: "slow down" }, 429)],
    ["status 500", () => jsonReply({ error: "broken" }, 500)],
    ["a network failure", new TypeError("Network connection lost")],
    ["a time-out", new DOMException("timed out", "TimeoutError")],
  ])("answers 502 could-not-send on %s", async (_label, answer: FakeAnswer) => {
    fakeOutside({ supabase: SUPABASE_USER, gmail: answer });
    const response = await postJson(VALID_REQUEST);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ detail: GMAIL_FAILED });
  });

  it.each([
    ["<html>", () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["{}", () => jsonReply({})],
  ])("answers 502 check-your-Sent-folder when Gmail answers 200 with %s", async (_label, answer) => {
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
  ])("does not echo either token when Gmail answers %s", async (_label, answer: FakeAnswer) => {
    fakeOutside({ supabase: SUPABASE_USER, gmail: answer });
    const response = await postJson(VALID_REQUEST);
    expect(response.ok).toBe(false);
    const text = await response.text();
    expect(text).not.toContain(GOOGLE_TOKEN);
    expect(text).not.toContain(SUPABASE_TOKEN);
  });
});
