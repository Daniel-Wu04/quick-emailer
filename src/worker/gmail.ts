// The Gmail routes: whether the caller has a Google token.
// They run only after the sign-in check, and every failure reply is JSON with a `detail` string.
import { Hono } from "hono";
import { requireUser, type AppEnv } from "./auth";

// The Google token is sent on in a header, so only characters that are safe there are accepted.
const GOOGLE_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

// Returns the Google token from its header, or null when it is missing or unusable.
function readGoogleToken(header: string | undefined): string | null {
  const token = (header ?? "").trim();
  return GOOGLE_TOKEN_PATTERN.test(token) ? token : null;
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
