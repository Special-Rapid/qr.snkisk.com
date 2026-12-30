import { originOf, verifiedOperator, type MobileReleaseAdminEnv } from "./mobile-release-admin";

export const HISTORICAL_PAIR_RETENTION_PATH = "/api/admin/historical-pair-retention";
const historicalPairDisposition = ["empty", "rate", "protected", "unknown", "eligible", "scheduled", "unavailable"] as const;
const historicalPairDiagnosis = [
  "empty", "rate", "linked", "retired", "pending", "uncertain", "busy", "eligible", "scheduled",
  "active_inconsistent", "expired_events", "live_events", "referenced_events", "session_with_events",
  "expired_unlinked_session", "session_with_expired_events", "expired_abandoned_claim",
  "expired_claim_registered", "expired_claim_alarm", "expired_claim_grace",
  "expired_claim_confirmed", "expired_claim_events", "expired_claim_unknown_shape",
  "interrupted_confirmation", "interrupted_revocation", "terminal_without_reference",
  "unrecognized_storage", "unrecognized_session", "mismatched_room", "unavailable",
] as const;
const eventCleanupDisposition = [
  "empty", "cleared", "protected", "busy", "live_events", "unrecognized_storage", "unavailable",
] as const;
export type HistoricalPairDisposition = typeof historicalPairDisposition[number] | typeof historicalPairDiagnosis[number]
  | typeof eventCleanupDisposition[number];
export type HistoricalPairMode = "inspect" | "schedule" | "diagnose" | "cleanup-events" | "cleanup-unlinked" | "cleanup-expired-claim";

const maxBatchSize = 16;
const objectIdPattern = /^[a-f0-9]{64}$/;

export async function handleHistoricalPairRetention(
  request: Request,
  env: MobileReleaseAdminEnv,
  json: (body: unknown, status?: number) => Response,
  limitBody: (request: Request) => Promise<Request | Response>,
  inspectRoom: (id: string, mode: HistoricalPairMode) => Promise<HistoricalPairDisposition>,
): Promise<Response> {
  const origin = originOf(env.MOBILE_RELEASE_ADMIN_ORIGIN);
  if (!origin || new URL(request.url).origin !== origin) return json({ error: "not_found" }, 404);
  if (!await verifiedOperator(request, env)) return json({ error: "forbidden" }, 403);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (request.headers.get("origin") !== origin) return json({ error: "forbidden_origin" }, 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return json({ error: "unsupported_media_type" }, 415);
  }
  if (!request.body) return json({ error: "invalid_request" }, 400);
  const bounded = await limitBody(request);
  if (bounded instanceof Response) return bounded;
  const input = await bounded.json<unknown>().catch(() => null);
  if (!input || typeof input !== "object" || !("mode" in input) || !("ids" in input)
    || (input.mode !== "inspect" && input.mode !== "schedule" && input.mode !== "diagnose"
      && input.mode !== "cleanup-events" && input.mode !== "cleanup-unlinked" && input.mode !== "cleanup-expired-claim")
    || !Array.isArray(input.ids) || !input.ids.length || input.ids.length > maxBatchSize
    || !input.ids.every((id): id is string => typeof id === "string" && objectIdPattern.test(id))
    || new Set(input.ids).size !== input.ids.length) return json({ error: "invalid_request" }, 400);

  const { mode, ids } = input;
  const outcomes = await Promise.allSettled(ids.map(async id => inspectRoom(id, mode)));
  const categories = mode === "diagnose" ? historicalPairDiagnosis
    : mode.startsWith("cleanup-") ? eventCleanupDisposition : historicalPairDisposition;
  const counts = Object.fromEntries(categories.map(disposition => [disposition, 0]));
  for (const outcome of outcomes) {
    const disposition = outcome.status === "fulfilled" ? outcome.value : "unavailable";
    const key = Object.hasOwn(counts, disposition) ? disposition : "unavailable";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return json({ mode, counts }, (counts['unavailable'] ?? 0) > 0 ? 503 : 200);
}
