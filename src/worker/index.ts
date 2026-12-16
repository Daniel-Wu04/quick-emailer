// The Worker: answers /api/health, the Gmail routes under /api/gmail/ (sign-in status and sending one email), and a
// JSON 404 for any other /api/ address. All other addresses are served as static pages.
// Every /api/ reply is marked uncacheable and not to be content-sniffed.
import { Hono } from "hono";
import type { AppEnv } from "./auth";
import { gmail } from "./gmail";

const app = new Hono<AppEnv>();

app.use("/api/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});
app.get("/api/health", (c) => c.json({ status: "ok" }));
app.route("/api/gmail", gmail);
app.all("/api/*", (c) => c.json({ detail: "Not found." }, 404));

export default app;
