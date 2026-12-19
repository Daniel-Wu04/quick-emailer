// The sign-in check: reads the caller's Supabase token, asks Supabase Auth which user it belongs to, then asks the
// hosted allow list whether that user may use the app. A request that fails the check ends here with a JSON reply
// whose `detail` says why.
import { createMiddleware } from "hono/factory";

/** The Worker's settings. Optional, because nothing guarantees they were set where it runs. */
export type Bindings = {
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GMAIL_STORE_KEY?: string;
  DB?: D1Database;
};
/** The caller, as Supabase Auth describes them. */
export type SignedInUser = { id: string; email: string | null };
/** The types shared by the app and its routes: the settings, and the caller once signed in. */
export type AppEnv = { Bindings: Bindings; Variables: { user: SignedInUser } };

// The token is sent on in a header, so only characters that are safe there are accepted.
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{1,8192}$/;
const SUPABASE_TIMEOUT_MS = 10_000;
const ASK_FOR_BEARER = { "WWW-Authenticate": "Bearer" };

// Returns the token from an `Authorization: Bearer <token>` header, or null when the header is missing or unusable.
function readBearerToken(header: string | undefined): string | null {
  const value = header ?? "";
  const space = value.indexOf(" ");
  const scheme = space === -1 ? value : value.slice(0, space);
  const token = space === -1 ? "" : value.slice(space + 1).trim();
  if (scheme.toLowerCase() !== "bearer" || !TOKEN_PATTERN.test(token)) return null;
  return token;
}

// Reads the caller from Supabase's reply, or returns null when the reply does not describe a usable user.
async function readUser(response: Response): Promise<SignedInUser | null> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const { id, email } = payload as Record<string, unknown>;
  if (typeof id !== "string" || id === "") return null;
  return { id, email: typeof email === "string" ? email : null };
}

// The allow list's verdict on the caller: on it, not on it, the token refused, or no usable answer.
type ListVerdict = "listed" | "not_listed" | "token_refused" | "no_answer";

// Reads the list's 200 reply: exactly `true` or `false` as JSON, or "no_answer" for any other body.
async function readListed(response: Response): Promise<ListVerdict> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return "no_answer";
  }
  if (payload === true) return "listed";
  if (payload === false) return "not_listed";
  return "no_answer";
}

// Asks the hosted allow list (`public.is_listed()`) about the token's owner; never throws.
async function askList(supabaseUrl: string, publishableKey: string, token: string): Promise<ListVerdict> {
  let response: Response;
  try {
    const headers = new Headers({
      Authorization: `Bearer ${token}`,
      apikey: publishableKey,
      "Content-Type": "application/json",
    });
    response = await fetch(`${supabaseUrl}/rest/v1/rpc/is_listed`, {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
    });
  } catch {
    return "no_answer";
  }
  if (response.status === 401) return "token_refused";
  // Any other status, 403 included (the database refused the call), is a server fault, never "not listed".
  if (response.status !== 200) return "no_answer";
  return readListed(response);
}

/**
 * Lets a request through only when Supabase Auth confirms its token and the allow list answers that the caller is on
 * it, and stores the caller as `user`. Without a usable answer from the list the request is refused (fail closed).
 */
export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  const token = readBearerToken(c.req.header("Authorization"));
  if (token === null) {
    return c.json({ detail: "A Supabase access token is required." }, 401, ASK_FOR_BEARER);
  }

  const supabaseUrl = (c.env.SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
  if (supabaseUrl === "") {
    return c.json({ detail: "Server configuration is missing SUPABASE_URL." }, 503);
  }
  const publishableKey = (c.env.SUPABASE_PUBLISHABLE_KEY ?? "").trim();
  if (publishableKey === "") {
    return c.json({ detail: "Server configuration is missing SUPABASE_PUBLISHABLE_KEY." }, 503);
  }

  let response: Response;
  try {
    const headers = new Headers({ Authorization: `Bearer ${token}`, apikey: publishableKey });
    response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
    });
  } catch {
    return c.json({ detail: "Supabase Auth is temporarily unavailable." }, 503);
  }

  if (response.status === 401 || response.status === 403) {
    return c.json({ detail: "The Supabase session is invalid or expired." }, 401, ASK_FOR_BEARER);
  }
  const user = response.ok ? await readUser(response) : null;
  if (user === null) {
    return c.json({ detail: "Supabase Auth could not verify the session." }, 503);
  }

  const verdict = await askList(supabaseUrl, publishableKey, token);
  if (verdict === "token_refused") {
    return c.json({ detail: "The Supabase session is invalid or expired." }, 401, ASK_FOR_BEARER);
  }
  if (verdict === "not_listed") {
    return c.json({ detail: "This account does not have access to Quick Emailer.", code: "not_listed" }, 403);
  }
  if (verdict !== "listed") {
    return c.json({ detail: "The access list could not be checked. Try again." }, 503);
  }

  c.set("user", user);
  await next();
});
