import { env } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import migration from "../migrations/0009_mobile_release_policy.sql?raw";
import worker from "../src/index";
import { MOBILE_RELEASE_ADMIN_PATH } from "../src/mobile-release-admin";

it("allows the configured operator to read and publish a confirmed policy revision", async () => {
  const origin = "https://release-admin.example";
  const issuer = "https://release-fixture.cloudflareaccess.com";
  const audience = "qr-release-fixture";
  const operator = "operator-fixture";
  const url = new URL(MOBILE_RELEASE_ADMIN_PATH, origin);
  const configured = {
    ...env,
    MOBILE_RELEASE_ADMIN_ORIGIN: origin,
    MOBILE_RELEASE_ACCESS_ISSUER: issuer,
    MOBILE_RELEASE_ACCESS_AUDIENCE: audience,
    MOBILE_RELEASE_ACCESS_OPERATOR: operator,
  };
  const statements = migration.trim().split(/;\n\n/);
  await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));

  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
  const mockFetch = vi.fn(async (url: string) => {
    expect(url).toBe(issuer + "/cdn-cgi/access/certs");
    return Response.json({ keys: [publicJwk] });
  });
  vi.stubGlobal("fetch", mockFetch);
  try {
    const sign = (subject: string, target: string) => new SignJWT({ type: "app" })
      .setProtectedHeader({ alg: "RS256", kid: "fixture-key" })
      .setIssuer(issuer).setAudience(target).setSubject(subject).setIssuedAt().setExpirationTime("5m")
      .sign(privateKey);
    const token = await sign(operator, audience);
    const access = { "cf-access-jwt-assertion": token };
    expect((await worker.fetch(new Request(url, { headers: access }), env)).status).toBe(404);
    expect((await worker.fetch(new Request(url), configured)).status).toBe(403);
    expect((await worker.fetch(new Request(url, {
      headers: { "cf-access-jwt-assertion": await sign("different-operator", audience) },
    }), configured)).status).toBe(403);
    expect((await worker.fetch(new Request(url, {
      headers: { "cf-access-jwt-assertion": await sign(operator, "other-application") },
    }), configured)).status).toBe(403);

    const current = await worker.fetch(new Request(url, { headers: access }), configured);
    expect(current.status).toBe(200);
    expect(current.headers.get("cache-control")).toBe("no-store");
    expect(await current.json()).toEqual({ currentRevision: 0, policy: null });
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe(`${issuer}/cdn-cgi/access/certs`);

    const command = {
      confirmed: true,
      expectedRevision: 0,
      operationId: "test-operation",
      reason: "Start policy",
      settings: { mode: "normal", expiresAt: Date.now() + 60_000 },
    };
    const post = (body: object, requestOrigin: string = origin) => worker.fetch(new Request(url, {
      method: "POST",
      headers: { ...access, origin: requestOrigin, "content-type": "application/json" },
      body: JSON.stringify(body),
    }), configured);
    expect((await post(command, "https://different-site.example")).status).toBe(403);
    expect((await post({ ...command, confirmed: false })).status).toBe(400);
    expect(await (await post(command)).json()).toEqual({ status: "committed", revision: 1 });
    expect((await post({ ...command, operationId: "later-operation" })).status).toBe(409);
    const saved = await env.DB.prepare("SELECT actor FROM mobile_release_policy_revisions WHERE revision = 1").first();
    expect(saved).toEqual({ actor: operator });
  } finally {
    vi.unstubAllGlobals();
  }
});
