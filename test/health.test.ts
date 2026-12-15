// Checks that the Worker answers /api/health and returns a JSON 404 for any other /api/ address.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("health", () => {
  it("answers ok", async () => {
    const response = await exports.default.fetch(new Request("https://emailer.test/api/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
  it("answers 404 JSON for an unknown api path", async () => {
    const response = await exports.default.fetch(new Request("https://emailer.test/api/nope"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ detail: "Not found." });
  });
});
