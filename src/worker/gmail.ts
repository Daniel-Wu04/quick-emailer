// The Gmail routes: whether the caller has a Google token, and sending one plain-text email through Gmail.
// Both run only after the sign-in check, and every failure reply is JSON with a `detail` string.
import { Hono } from "hono";
import { requireUser, type AppEnv } from "./auth";

type SendRequest = { to: string; subject: string; body: string };

// The Google token is sent on in a header, so only characters that are safe there are accepted.
const GOOGLE_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{1,4096}$/;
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
const GOOGLE_TOKEN_MISSING = "The Google provider token is missing. Sign out and sign in with Google again.";
const GMAIL_UNAUTHORIZED = "Gmail authorization is invalid or lacks gmail.send permission.";
const GMAIL_FAILED = "Gmail could not send the message.";
const GMAIL_REPLY_UNREADABLE =
  "Gmail accepted the message but its reply could not be read. Check your Sent folder before sending again.";

const encoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Returns the Google token from its header, or null when it is missing or unusable.
function readGoogleToken(header: string | undefined): string | null {
  const token = (header ?? "").trim();
  return GOOGLE_TOKEN_PATTERN.test(token) ? token : null;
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

/** The Gmail routes, served under /api/gmail. */
export const gmail = new Hono<AppEnv>();

gmail.get("/auth/status", requireUser, (c) => {
  const user = c.get("user");
  return c.json({
    connected: readGoogleToken(c.req.header("X-Google-Access-Token")) !== null,
    user_id: user.id,
    email: user.email,
  });
});

gmail.post("/messages", requireUser, async (c) => {
  const googleToken = readGoogleToken(c.req.header("X-Google-Access-Token"));
  if (googleToken === null) {
    return c.json({ detail: GOOGLE_TOKEN_MISSING }, 401);
  }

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

  let response: Response;
  try {
    response = await fetch(GMAIL_SEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${googleToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(GMAIL_TIMEOUT_MS),
    });
  } catch {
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
