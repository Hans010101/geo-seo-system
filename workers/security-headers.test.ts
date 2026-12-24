import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SECURITY_HEADERS } from "../shared/security-headers";
import { app } from "./index";

describe("security headers", () => {
  it("are the same for pages and API", async () => {
    const file = readFileSync("client/public/_headers", "utf8").trim().split("\n").slice(1).map((line) => line.trim());
    expect(file).toEqual(Object.entries(SECURITY_HEADERS).map(([name, value]) => `${name}: ${value}`));
    const res = await app.request("/api/trpc/auth.me", {}, {});
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(name)).toBe(value);
  });
});
