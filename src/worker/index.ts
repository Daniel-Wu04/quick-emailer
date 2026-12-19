// The Worker: answers /api/health, Connect Gmail under /api/google/ (connect, Google's callback, status, disconnect),
// sending one email under /api/gmail/, and a JSON 404 for any other /api/ address. All other addresses are served as
// static pages. Every /api/ reply is marked uncacheable and not to be content-sniffed.
import { Hono } from "hono";
import type { AppEnv } from "./auth";
import { gmail } from "./gmail";
import { google } from "./google";

const app = new Hono<AppEnv>();

app.use("/api/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});
app.get("/api/health", (c) => c.json({ status: "ok" }));
app.route("/api/google", google);
app.route("/api/gmail", gmail);
app.all("/api/*", (c) => c.json({ detail: "Not found." }, 404));

export default app;
