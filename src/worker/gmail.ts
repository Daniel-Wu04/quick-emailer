// The Gmail route: sending one plain-text email through Gmail as the caller, with the Gmail permission they stored
// through Connect Gmail (google.ts). It runs only after the sign-in check, and every failure reply is JSON with a
// `detail` string.
import { Hono, type Context } from "hono";
import { requireUser, type AppEnv } from "./auth";
import { type AccessTokenOutcome, getAccessToken, readGoogleSettings } from "./google";

type SendRequest = { to: string; subject: string; body: string };

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// The recipient becomes the `To:` header. These limits keep one request to one recipient and no extra header.
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const ADDRESS_LIST_CHARACTERS = /[()<>[\]:;,\\"]/;
const PLAIN_SUBJECT = /^[\x20-\x7e]+$/;
const PLAIN_SUBJECT_MAX_LENGTH = 69;
const ENCODED_WORD_MAX_BYTES = 39;
const BASE64_LINE_LENGTH = 76;
const BODY_MAX_LENGTH = 100_000;
const GMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
const GMAIL_TIMEOUT_MS = 20_000;
const CRLF = "\r\n";

const INVALID_REQUEST = "The request must be JSON with to, subject and body.";
const GMAIL_NOT_CONNECTED = "Gmail is not connected for this account. Connect Gmail on the Account page.";
const GMAIL_ACCESS_ENDED = "Gmail access for this account has ended. Connect Gmail again on the Account page.";
const NOT_CONNECTED_CODE = "gmail_not_connected";
const GOOGLE_RENEWAL_FAILED = "Google could not renew Gmail access. Try again.";
const GMAIL_UNAUTHORIZED = "Gmail authorization is invalid or lacks gmail.send permission.";
const GMAIL_FAILED = "Gmail could not send the message.";
const GMAIL_REPLY_UNREADABLE =
  "Gmail accepted the message but its reply could not be read. Check your Sent folder before sending again.";

const encoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Standard base64 of some bytes. Works in slices so a large body does not overflow the call stack.
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

// The subject as a header value: as it is when short plain ASCII, otherwise as RFC 2047 encoded-words.
function encodeSubject(subject: string): string {
  if (PLAIN_SUBJECT.test(subject) && subject.length <= PLAIN_SUBJECT_MAX_LENGTH) return subject;
  const chunks: Uint8Array[] = [];
  let chunk: number[] = [];
  for (const codePoint of subject) {
    const bytes = encoder.encode(codePoint);
    if (chunk.length + bytes.length > ENCODED_WORD_MAX_BYTES) {
      chunks.push(Uint8Array.from(chunk));
      chunk = [];
    }
    chunk.push(...bytes);
  }
  if (chunk.length > 0) chunks.push(Uint8Array.from(chunk));
  return chunks.map((bytes) => `=?UTF-8?B?${toBase64(bytes)}?=`).join(`${CRLF} `);
}

/** Checks a send request's fields and returns them ready to use, or the reason they cannot be used. */
export function parseSendRequest(value: unknown): { ok: true; message: SendRequest } | { ok: false; detail: string } {
  if (!isPlainObject(value)) return { ok: false, detail: INVALID_REQUEST };
  const { to, subject, body } = value;

  const recipient = typeof to === "string" ? to.trim() : "";
  if (
    recipient.length < 3 ||
    recipient.length > 320 ||
    !EMAIL_PATTERN.test(recipient) ||
    !PRINTABLE_ASCII.test(recipient) ||
    ADDRESS_LIST_CHARACTERS.test(recipient)
  ) {
    return { ok: false, detail: "A valid recipient email address is required." };
  }

  if (typeof subject !== "string" || subject.length < 1 || subject.length > 998) {
    return { ok: false, detail: "A subject of 1 to 998 characters is required." };
  }
  if (subject.includes("\r") || subject.includes("\n")) {
    return { ok: false, detail: "The subject cannot contain line breaks." };
  }

  if (typeof body !== "string" || body.length < 1) {
    return { ok: false, detail: "A message body is required." };
  }
  if (body.length > BODY_MAX_LENGTH) {
    return { ok: false, detail: "The message body is too long (100,000 characters at most)." };
  }

  return { ok: true, message: { to: recipient, subject, body } };
}

/** Builds the plain-text email Gmail expects, base64url-encoded. Expects fields that passed `parseSendRequest`. */
export function buildRawMessage(to: string, subject: string, body: string): string {
  const bodyBase64 = toBase64(encoder.encode(body.replace(/\r\n|\r|\n/g, CRLF)));
  const bodyLines: string[] = [];
  for (let start = 0; start < bodyBase64.length; start += BASE64_LINE_LENGTH) {
    bodyLines.push(bodyBase64.slice(start, start + BASE64_LINE_LENGTH));
  }
  const lines = [
    `To: ${to}`,
    `Subject: ${encodeSubject(subject)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    ...bodyLines,
  ];
  const message = lines.map((line) => `${line}${CRLF}`).join("");
  return toBase64(encoder.encode(message)).replace(/\+/g, "-").replace(/\//g, "_");
}

// The reply when no access token could be had: not connected or ended (409), or Google could not renew it (502).
function replyWithoutToken(c: Context<AppEnv>, outcome: Exclude<AccessTokenOutcome, { kind: "token" }>) {
  switch (outcome.kind) {
    case "not_connected":
      return c.json({ detail: GMAIL_NOT_CONNECTED, code: NOT_CONNECTED_CODE }, 409);
    case "ended":
      return c.json({ detail: GMAIL_ACCESS_ENDED, code: NOT_CONNECTED_CODE }, 409);
    case "temporary_failure":
      return c.json({ detail: GOOGLE_RENEWAL_FAILED }, 502);
  }
}

// Hands the message to Gmail with this access token. Returns null on a network failure or time-out.
async function sendToGmail(accessToken: string, raw: string): Promise<Response | null> {
  try {
    return await fetch(GMAIL_SEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(GMAIL_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
}

/** The Gmail routes, served under /api/gmail. */
export const gmail = new Hono<AppEnv>();

gmail.post("/messages", requireUser, async (c) => {
  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    return c.json({ detail: INVALID_REQUEST }, 422);
  }
  if (!isPlainObject(payload)) {
    return c.json({ detail: INVALID_REQUEST }, 422);
  }
  const parsed = parseSendRequest(payload);
  if (!parsed.ok) {
    return c.json({ detail: parsed.detail }, 422);
  }
  const { to, subject, body } = parsed.message;
  const raw = buildRawMessage(to, subject, body);

  const checked = await readGoogleSettings(c.env);
  if (!checked.ok) {
    return c.json({ detail: checked.detail }, 503);
  }
  const userId = c.get("user").id;

  let access = await getAccessToken(checked.settings, userId);
  if (access.kind !== "token") {
    return replyWithoutToken(c, access);
  }
  let response = await sendToGmail(access.token, raw);
  // A 401 means Gmail did not take the message, so one more try with a token just renewed cannot send it twice.
  if (response !== null && response.status === 401 && !access.renewed) {
    access = await getAccessToken(checked.settings, userId, true);
    if (access.kind !== "token") {
      return replyWithoutToken(c, access);
    }
    response = await sendToGmail(access.token, raw);
  }
  if (response === null) {
    return c.json({ detail: GMAIL_FAILED }, 502);
  }

  if (response.status === 401 || response.status === 403) {
    return c.json({ detail: GMAIL_UNAUTHORIZED }, 401);
  }
  if (!response.ok) {
    return c.json({ detail: GMAIL_FAILED }, 502);
  }

  let sent: unknown;
  try {
    sent = await response.json();
  } catch {
    return c.json({ detail: GMAIL_REPLY_UNREADABLE }, 502);
  }
  if (!isPlainObject(sent)) {
    return c.json({ detail: GMAIL_REPLY_UNREADABLE }, 502);
  }
  const { id, threadId, labelIds } = sent;
  if (typeof id !== "string" || id === "") {
    return c.json({ detail: GMAIL_REPLY_UNREADABLE }, 502);
  }
  return c.json(
    {
      id,
      thread_id: typeof threadId === "string" ? threadId : null,
      label_ids: Array.isArray(labelIds) ? labelIds.filter((label): label is string => typeof label === "string") : [],
    },
    201,
  );
});
