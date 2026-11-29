import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import app from "../index";

// Tests should use unique IPs to avoid being rate limited
function request(path: string, ip: string, init: RequestInit = {}) {
  // NOTE: the URL is arbitrary, exports.default refers to
  // the hono app in index.ts
  return exports.default.fetch(`https://api.license-manager.test${path}`, {
    ...init,
    headers: { "cf-connecting-ip": ip },
  });
}

function badActivateRequest(ip: string) {
  return request("/v1/activate", ip, { method: "POST", body: "{not json" });
}

function exhaustActivateLimit(ip: string) {
  return Promise.all(Array.from({ length: 20 }, () => badActivateRequest(ip)));
}

describe("worker entry point", () => {
  it("serves the public key built from JWT_PRIVATE_KEY", async () => {
    const res = await request("/v1/jwks", crypto.randomUUID());

    expect(res.status).toBe(200);

    // test-kid is the default from test-utils generateKey()
    expect(await res.json()).toEqual({ keys: [expect.objectContaining({ kid: "test-kid" })] });
  });

  it("rate limits /v1/activate per client after 20 requests", async () => {
    const ip = crypto.randomUUID();
    await exhaustActivateLimit(ip);

    const res = await badActivateRequest(ip);

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "RateLimited" });
  });

  it("does not rate limit /v1/jwks for a client limited on /v1/activate", async () => {
    const ip = crypto.randomUUID();
    await exhaustActivateLimit(ip);

    const res = await request("/v1/jwks", ip);

    expect(res.status).toBe(200);
  });

  describe("GET /v1/health", () => {
    it("answers 200 when config is valid and D1 is reachable", async () => {
      const res = await request("/v1/health", crypto.randomUUID());

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok" });
    });

    it("is not rate limited for a client limited on /v1/activate", async () => {
      const ip = crypto.randomUUID();
      await exhaustActivateLimit(ip);

      const res = await request("/v1/health", ip);

      expect(res.status).toBe(200);
    });

    it("answers 503 when D1 query fails", async () => {
      const brokenDb = {
        prepare: () => ({
          first: () => Promise.reject(new Error("D1_ERROR: network connection lost")),
        }),
      };

      const res = await app.request("/v1/health", {}, { ...env, DB: brokenDb });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "fail" });
    });

    it("answers 503 when config is invalid", async () => {
      const res = await app.request("/v1/health", {}, { ...env, SEAT_LIMIT: "0" });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "fail" });
    });
  });

  describe("CORS", () => {
    const allowed = "chrome-extension://allowed";

    function preflight(origin: string) {
      return app.request(
        "/v1/activate",
        {
          method: "OPTIONS",
          headers: {
            Origin: origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
          },
        },
        { ...env, CORS_ORIGINS: `https://other.example,${allowed}` },
      );
    }

    it("allows a preflight from a listed origin", async () => {
      const res = await preflight(allowed);

      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(allowed);
      expect(res.headers.get("access-control-allow-methods")).toBe("GET,POST");
      expect(res.headers.get("access-control-max-age")).toBe("86400");
    });

    it("refuses a preflight from an unlisted origin", async () => {
      const res = await preflight("https://evil.example");

      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    });

    it("adds the CORS header to a rate limited response", async () => {
      const ip = crypto.randomUUID();
      await exhaustActivateLimit(ip);

      const res = await app.request(
        "/v1/activate",
        { method: "POST", headers: { Origin: allowed, "cf-connecting-ip": ip } },
        { ...env, CORS_ORIGINS: allowed },
      );

      expect(res.status).toBe(429);
      expect(res.headers.get("access-control-allow-origin")).toBe(allowed);
    });
  });

  describe("env var parsing", () => {
    function jwksWith(overrides: Record<string, string>) {
      return app.request("/v1/jwks", {}, { ...env, ...overrides });
    }

    it("serves requests when the config is valid", async () => {
      const res = await jwksWith({});

      expect(res.status).toBe(200);
    });

    it.each([
      ["SEAT_LIMIT", "0"],
      ["SEAT_LIMIT", "one"],
      ["SEAT_LIMIT", "1.5"],
      ["TOKEN_TTL_SECONDS", "abc"],
      ["TOKEN_TTL_SECONDS", ""],
      ["TOKEN_ISSUER", ""],
    ])("answers 500 when %s is %j", async (name, value) => {
      const res = await jwksWith({ [name]: value });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "InternalServerError" });
    });
  });
});
