// The sign-in check: reads the caller's Supabase token and asks Supabase Auth which user it belongs to.
// A request that fails the check ends here with a JSON reply whose `detail` says why.
import { createMiddleware } from "hono/factory";

/** The Worker's settings. Optional, because nothing guarantees they were set where it runs. */
export type Bindings = { SUPABASE_URL?: string; SUPABASE_PUBLISHABLE_KEY?: string };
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

/** Lets a request through only when Supabase Auth confirms its token, and stores the caller as `user`. */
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

  c.set("user", user);
  await next();
});
