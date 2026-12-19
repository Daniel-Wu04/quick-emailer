// Connect Gmail, served under /api/google: start connecting (connect), the address Google sends the browser back to
// (callback), whether the caller has a connection (status), and ending it (disconnect). Also the store of each
// person's Gmail permission in the database, and what sending needs from it: an access token for a user.
// Google's tokens, the authorization code, the client secret, the store key, the state and the cookie value are never
// logged, and never put in a reply other than the one that hands the state and cookie to the browser.
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { requireUser, type AppEnv, type Bindings } from "./auth";
import {
  type StoreKeys,
  checkState,
  deriveStoreKeys,
  fromBase64Url,
  hashNonce,
  openSealed,
  randomBase64Url,
  sealValue,
  signState,
} from "./crypto";

const AUTHORIZATION_PAGE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const REQUESTED_SCOPES = `openid email ${SEND_SCOPE}`;
const CALLBACK_PATH = "/api/google/callback";
const STATE_COOKIE = "qe_google_state";
const STATE_LIFETIME_SECONDS = 600;
const NONCE_BYTES = 32;
const STATE_MAX_LENGTH = 2048;
const CODE_MAX_LENGTH = 4096;
const EMAIL_MAX_LENGTH = 320;
// A stored access token is used only while it has more than this long left.
const STORED_TOKEN_MARGIN_SECONDS = 60;
const GOOGLE_TIMEOUT_MS = 10_000;
// Google's tokens end up in an Authorization header and in the database, so only characters safe in a header are
// accepted.
const GOOGLE_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

const fatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/** The settings Connect Gmail and sending need, checked and ready to use. */
export type GoogleSettings = { clientId: string; clientSecret: string; keys: StoreKeys; db: D1Database };
/** What asking for an access token for a send came to. `renewed` says the token was just made by Google. */
export type AccessTokenOutcome =
  | { kind: "token"; token: string; renewed: boolean }
  | { kind: "not_connected" }
  | { kind: "ended" }
  | { kind: "temporary_failure" };
/** Where the callback sends the browser: `/?gmail=<result>`. */
type CallbackResult = "connected" | "cancelled" | "invalid" | "no_permission" | "failed";
/** What Google gave in exchange for the authorization code, once checked. */
type GrantedPermission = {
  accessToken: string;
  refreshToken: string;
  scope: string;
  idToken: string;
  expiresIn: number;
};
type StoredTokens = {
  refresh_token_enc: string;
  access_token_enc: string | null;
  access_token_expires_at: number | null;
};

// Seconds since 1970, whole.
function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUsableToken(value: unknown): value is string {
  return typeof value === "string" && GOOGLE_TOKEN_PATTERN.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function missingSetting(name: string): { ok: false; detail: string } {
  return { ok: false, detail: `Server configuration is missing ${name}.` };
}

/**
 * Reads the Google settings and the database, or returns the detail of the 503 reply naming the first one that is
 * missing (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_STORE_KEY, DB), then whether the store key is usable.
 */
export async function readGoogleSettings(
  env: Bindings,
): Promise<{ ok: true; settings: GoogleSettings } | { ok: false; detail: string }> {
  const clientId = (env.GOOGLE_CLIENT_ID ?? "").trim();
  if (clientId === "") return missingSetting("GOOGLE_CLIENT_ID");
  const clientSecret = (env.GOOGLE_CLIENT_SECRET ?? "").trim();
  if (clientSecret === "") return missingSetting("GOOGLE_CLIENT_SECRET");
  const storeKey = (env.GMAIL_STORE_KEY ?? "").trim();
  if (storeKey === "") return missingSetting("GMAIL_STORE_KEY");
  if (!env.DB) return missingSetting("DB");
  const keys = await deriveStoreKeys(storeKey);
  if (keys === null) return { ok: false, detail: "Server configuration has an unusable GMAIL_STORE_KEY." };
  return { ok: true, settings: { clientId, clientSecret, keys, db: env.DB } };
}

// The state cookie, set with the nonce or cleared with an empty value and Max-Age=0.
function stateCookie(value: string, maxAge: number, secure: boolean): string {
  const cookie = `${STATE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/api/google; Max-Age=${maxAge}`;
  return secure ? `${cookie}; Secure` : cookie;
}

// Posts a form to Google with the time limit every call to Google uses. Throws on a network failure or time-out.
function postToGoogle(url: string, fields: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
  });
}

// Reads a JSON object from Google's answer, or returns null when the answer is not one (or cannot be read in time).
async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await response.json();
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

// Exchanges the authorization code for Google's tokens. Returns null unless the answer is usable.
async function exchangeCode(
  settings: GoogleSettings,
  code: string,
  redirectUri: string,
): Promise<GrantedPermission | null> {
  let response: Response;
  try {
    response = await postToGoogle(TOKEN_URL, {
      code,
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const answer = await readJsonObject(response);
  if (answer === null) return null;
  const { access_token, refresh_token, scope, id_token, expires_in } = answer;
  if (
    !isUsableToken(access_token) ||
    !isUsableToken(refresh_token) ||
    !isNonEmptyString(scope) ||
    !isNonEmptyString(id_token) ||
    !isPositiveNumber(expires_in)
  ) {
    return null;
  }
  return { accessToken: access_token, refreshToken: refresh_token, scope, idToken: id_token, expiresIn: expires_in };
}

// Reads the verified Gmail address from Google's ID token, or returns null when it has none.
// The signature is not checked: Google's OpenID Connect page says an ID token received directly from Google's token
// address over HTTPS can be trusted as coming from Google, and this one comes straight from exchangeCode.
function readVerifiedEmail(idToken: string): string | null {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  const bytes = fromBase64Url(parts[1] as string);
  if (bytes === null) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(fatalDecoder.decode(bytes));
  } catch {
    return null;
  }
  if (!isPlainObject(claims)) return null;
  const { email, email_verified } = claims;
  if (!isNonEmptyString(email) || email.length > EMAIL_MAX_LENGTH || email_verified !== true) return null;
  return email;
}

// Seals both tokens for the user and stores the connection, replacing any earlier one. Throws when it cannot.
async function saveConnection(
  settings: GoogleSettings,
  userId: string,
  email: string,
  granted: GrantedPermission,
  now: number,
): Promise<void> {
  const refreshSealed = await sealValue(settings.keys, userId, "refresh", granted.refreshToken);
  const accessSealed = await sealValue(settings.keys, userId, "access", granted.accessToken);
  await settings.db
    .prepare(
      `INSERT INTO gmail_connections (user_id, google_email, refresh_token_enc, access_token_enc,
         access_token_expires_at, scopes, connected_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         google_email = excluded.google_email,
         refresh_token_enc = excluded.refresh_token_enc,
         access_token_enc = excluded.access_token_enc,
         access_token_expires_at = excluded.access_token_expires_at,
         scopes = excluded.scopes,
         connected_at = excluded.connected_at,
         updated_at = excluded.updated_at`,
    )
    .bind(userId, email, refreshSealed, accessSealed, Math.floor(now + granted.expiresIn), granted.scope, now, now)
    .run();
}

function readStoredTokens(db: D1Database, userId: string): Promise<StoredTokens | null> {
  return db
    .prepare(
      "SELECT refresh_token_enc, access_token_enc, access_token_expires_at FROM gmail_connections WHERE user_id = ?",
    )
    .bind(userId)
    .first<StoredTokens>();
}

async function deleteConnection(db: D1Database, userId: string): Promise<void> {
  await db.prepare("DELETE FROM gmail_connections WHERE user_id = ?").bind(userId).run();
}

// Asks Google for a new access token with the stored permission, and stores it when Google gives one.
async function renewAccessToken(
  settings: GoogleSettings,
  userId: string,
  refreshToken: string,
): Promise<AccessTokenOutcome> {
  let response: Response;
  try {
    response = await postToGoogle(TOKEN_URL, {
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });
  } catch {
    return { kind: "temporary_failure" };
  }
  const answer = await readJsonObject(response);
  if (response.ok && answer !== null && isUsableToken(answer.access_token) && isPositiveNumber(answer.expires_in)) {
    const now = nowInSeconds();
    const accessSealed = await sealValue(settings.keys, userId, "access", answer.access_token);
    await settings.db
      .prepare(
        "UPDATE gmail_connections SET access_token_enc = ?, access_token_expires_at = ?, updated_at = ? WHERE user_id = ?",
      )
      .bind(accessSealed, Math.floor(now + answer.expires_in), now, userId)
      .run();
    return { kind: "token", token: answer.access_token, renewed: true };
  }
  // Google says the permission is no longer valid (withdrawn, expired or replaced), so it is of no further use.
  if (answer !== null && answer.error === "invalid_grant") {
    await deleteConnection(settings.db, userId);
    return { kind: "ended" };
  }
  return { kind: "temporary_failure" };
}

/**
 * Returns an access token for sending as this user: the stored one while it has more than a minute left (unless
 * `skipStored`), otherwise a new one from Google, which is then stored. A stored permission that no longer opens, or
 * that Google says is no longer valid, is deleted and reported as ended.
 */
export async function getAccessToken(
  settings: GoogleSettings,
  userId: string,
  skipStored = false,
): Promise<AccessTokenOutcome> {
  const stored = await readStoredTokens(settings.db, userId);
  if (stored === null) return { kind: "not_connected" };

  const refreshToken = await openSealed(settings.keys, userId, "refresh", stored.refresh_token_enc);
  if (refreshToken === null) {
    await deleteConnection(settings.db, userId);
    return { kind: "ended" };
  }

  const { access_token_enc, access_token_expires_at } = stored;
  if (
    !skipStored &&
    access_token_enc !== null &&
    access_token_expires_at !== null &&
    access_token_expires_at > nowInSeconds() + STORED_TOKEN_MARGIN_SECONDS
  ) {
    const accessToken = await openSealed(settings.keys, userId, "access", access_token_enc);
    if (accessToken !== null) return { kind: "token", token: accessToken, renewed: false };
  }

  return renewAccessToken(settings, userId, refreshToken);
}

// Decides where the callback sends the browser, storing the connection when everything checks.
async function finishConnecting(c: Context<AppEnv>, redirectUri: string): Promise<CallbackResult> {
  const checked = await readGoogleSettings(c.env);
  if (!checked.ok) return "failed";
  const { settings } = checked;

  // The state says which user started; the cookie says this browser is the one that started.
  const state = c.req.query("state");
  if (state === undefined || state === "" || state.length > STATE_MAX_LENGTH) return "invalid";
  const started = await checkState(settings.keys, state);
  if (started === null) return "invalid";
  const nonce = getCookie(c, STATE_COOKIE);
  if (nonce === undefined || (await hashNonce(nonce)) !== started.nonceHash) return "invalid";

  const error = c.req.query("error");
  if (error !== undefined) return error === "access_denied" ? "cancelled" : "failed";

  const code = c.req.query("code");
  if (code === undefined || code === "" || code.length > CODE_MAX_LENGTH) return "failed";

  const granted = await exchangeCode(settings, code, redirectUri);
  if (granted === null) return "failed";
  if (!granted.scope.split(" ").includes(SEND_SCOPE)) return "no_permission";
  const email = readVerifiedEmail(granted.idToken);
  if (email === null) return "failed";

  // An older stored permission is not revoked: revoking any token withdraws the whole approval, the new one included.
  await saveConnection(settings, started.userId, email, granted, nowInSeconds());
  return "connected";
}

/** The Connect Gmail routes, served under /api/google. */
export const google = new Hono<AppEnv>();

google.post("/connect", requireUser, async (c) => {
  const checked = await readGoogleSettings(c.env);
  if (!checked.ok) return c.json({ detail: checked.detail }, 503);
  const { settings } = checked;

  const requestUrl = new URL(c.req.url);
  const nonce = randomBase64Url(NONCE_BYTES);
  const state = await signState(settings.keys, {
    userId: c.get("user").id,
    nonceHash: await hashNonce(nonce),
    expiresAt: nowInSeconds() + STATE_LIFETIME_SECONDS,
  });
  const query = new URLSearchParams({
    client_id: settings.clientId,
    redirect_uri: `${requestUrl.origin}${CALLBACK_PATH}`,
    response_type: "code",
    scope: REQUESTED_SCOPES,
    access_type: "offline",
    prompt: "consent",
    state,
  });
  c.header("Set-Cookie", stateCookie(nonce, STATE_LIFETIME_SECONDS, requestUrl.protocol === "https:"));
  return c.json({ url: `${AUTHORIZATION_PAGE}?${query.toString()}` });
});

// No sign-in check here: the browser arrives from Google, and the user comes from the signed state alone.
google.get("/callback", async (c) => {
  const requestUrl = new URL(c.req.url);
  let result: CallbackResult;
  try {
    result = await finishConnecting(c, `${requestUrl.origin}${CALLBACK_PATH}`);
  } catch {
    result = "failed";
  }
  c.header("Set-Cookie", stateCookie("", 0, requestUrl.protocol === "https:"));
  return c.redirect(`${requestUrl.origin}/?gmail=${result}`, 302);
});

google.get("/status", requireUser, async (c) => {
  const checked = await readGoogleSettings(c.env);
  if (!checked.ok) return c.json({ detail: checked.detail }, 503);
  const row = await checked.settings.db
    .prepare("SELECT google_email FROM gmail_connections WHERE user_id = ?")
    .bind(c.get("user").id)
    .first<{ google_email: string }>();
  return c.json(row === null ? { connected: false, email: null } : { connected: true, email: row.google_email });
});

google.post("/disconnect", requireUser, async (c) => {
  const checked = await readGoogleSettings(c.env);
  if (!checked.ok) return c.json({ detail: checked.detail }, 503);
  const { settings } = checked;
  const userId = c.get("user").id;

  const stored = await readStoredTokens(settings.db, userId);
  if (stored === null) return c.json({ disconnected: true, revoked: false });

  let revoked = false;
  const refreshToken = await openSealed(settings.keys, userId, "refresh", stored.refresh_token_enc);
  if (refreshToken !== null) {
    try {
      const response = await postToGoogle(REVOKE_URL, { token: refreshToken });
      revoked = response.ok;
    } catch {
      revoked = false;
    }
  }
  // The row goes whatever Google said: the person asked for the connection to end here.
  await deleteConnection(settings.db, userId);
  return c.json({ disconnected: true, revoked });
});
