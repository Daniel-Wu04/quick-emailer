// The Worker: answers every request under /api/. All other addresses are served as static pages.
// Every /api/ reply is marked uncacheable and not to be content-sniffed.
import { Hono } from "hono";

const app = new Hono();

app.use("/api/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});
app.get("/api/health", (c) => c.json({ status: "ok" }));
app.all("/api/*", (c) => c.json({ detail: "Not found." }, 404));

export default app;
