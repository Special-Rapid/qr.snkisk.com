import { createRemoteJWKSet, jwtVerify } from "jose";
import { acceptsReleaseConsole, handleReleaseConsole } from "./mobile-release-console";
import { publishMobileReleasePolicy, readMobileReleasePolicy, type PolicySettings } from "./mobile-release-policy-store";

export const MOBILE_RELEASE_ADMIN_PATH = "/api/admin/mobile-release-policy";

export type MobileReleaseAdminEnv = {
  DB: D1Database;
  MOBILE_RELEASE_ADMIN_ORIGIN?: string;
  MOBILE_RELEASE_ACCESS_ISSUER?: string;
  MOBILE_RELEASE_ACCESS_AUDIENCE?: string;
  MOBILE_RELEASE_ACCESS_OPERATOR?: string;
  MOBILE_RELEASE_CONTROL_ENABLED?: string;
};

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export function originOf(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password
      && url.pathname === "/" && !url.search && !url.hash) return url.origin;
  } catch {
    return;
  }
  return undefined;
}

export async function verifiedOperator(request: Request, env: MobileReleaseAdminEnv): Promise<string | null> {
  const token = request.headers.get("cf-access-jwt-assertion");
  const issuer = originOf(env.MOBILE_RELEASE_ACCESS_ISSUER);
  const audience = env.MOBILE_RELEASE_ACCESS_AUDIENCE?.trim();
  const operator = env.MOBILE_RELEASE_ACCESS_OPERATOR?.trim();
  if (!token || !issuer || !audience || !operator) return null;
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    keySets.set(issuer, keys);
  }
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "sub"],
    });
    return payload['type'] === "app" && payload.sub === operator ? operator : null;
  } catch {
    return null;
  }
}

function parseSettings(value: unknown): PolicySettings | null {
  if (!value || typeof value !== "object" || !("expiresAt" in value)
    || typeof value.expiresAt !== "number" || !("mode" in value)) return null;
  const { mode, expiresAt } = value;
  if (mode === "normal" || mode === "maintenance") {
    return "minimumVersions" in value ? null : { mode, expiresAt };
  }
  if (mode !== "update_required" || !("minimumVersions" in value)) return null;
  const versions = value.minimumVersions;
  if (!versions || typeof versions !== "object" || !("ios" in versions) || !("android" in versions)) return null;
  const { ios, android } = versions;
  if ((ios !== null && typeof ios !== "string") || (android !== null && typeof android !== "string")) return null;
  return { mode, expiresAt, minimumVersions: { ios, android } };
}

export async function handleMobileReleaseAdmin(
  request: Request,
  env: MobileReleaseAdminEnv,
  json: (data: unknown, status?: number) => Response,
  limitBody: (request: Request) => Promise<Request | Response>,
): Promise<Response> {
  const origin = originOf(env.MOBILE_RELEASE_ADMIN_ORIGIN);
  if (!origin || new URL(request.url).origin !== origin) return json({ error: "not_found" }, 404);

  const actor = await verifiedOperator(request, env);
  if (!actor) return json({ error: "forbidden" }, 403);
  const consoleRequested = acceptsReleaseConsole(request);
  const enabled = env.MOBILE_RELEASE_CONTROL_ENABLED === "true";

  try {
    if (request.method === "GET") {
      if (consoleRequested) return await handleReleaseConsole(request, env.DB, actor, enabled);
      const snapshot = await readMobileReleasePolicy(env.DB);
      const response = json(snapshot ?? { currentRevision: 0, policy: null });
      response.headers.set("Vary", "Accept");
      return response;
    }
    if (request.method !== "POST") {
      const response = json({ error: "method_not_allowed" }, 405);
      response.headers.set("Allow", "GET, POST");
      return response;
    }
    if (request.headers.get("origin") !== origin) return json({ error: "forbidden_origin" }, 403);
    const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    const consoleForm = consoleRequested && mediaType === "application/x-www-form-urlencoded";
    if (!consoleForm && mediaType !== "application/json") return json({ error: "unsupported_media_type" }, 415);
    if (!request.body) return json({ error: "invalid_request" }, 400);

    const bounded = await limitBody(request);
    if (bounded instanceof Response) return bounded;
    if (consoleForm) return await handleReleaseConsole(bounded, env.DB, actor, enabled);
    const input = await bounded.json<unknown>().catch(() => null);
    if (!input || typeof input !== "object" || !("confirmed" in input) || input.confirmed !== true
      || !("expectedRevision" in input) || typeof input.expectedRevision !== "number"
      || !("operationId" in input) || typeof input.operationId !== "string"
      || !("reason" in input) || typeof input.reason !== "string" || !("settings" in input)) {
      return json({ error: "invalid_request" }, 400);
    }

    const settings = parseSettings(input.settings);
    if (!settings) return json({ error: "invalid_request" }, 400);
    if (settings.mode === "update_required") return json({ error: "release_verification_unavailable" }, 409);
    const { expectedRevision, operationId, reason } = input;
    const result = await publishMobileReleasePolicy(env.DB, { expectedRevision, operationId, reason, actor, settings }, Date.now());
    if (result.status === "invalid") return json({ error: "invalid_policy" }, 400);
    if (result.status === "conflict") return json({ error: "policy_conflict" }, 409);
    return json(result);
  } catch {
    return json({ error: "mobile_release_policy_unavailable" }, 503);
  }
}
