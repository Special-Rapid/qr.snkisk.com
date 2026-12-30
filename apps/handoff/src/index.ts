import { legacyPeer, peerRoom, peerAlarm, peerApi } from "./peers";
import { DurableObject } from "cloudflare:workers";
import { createConfirmationPhrase, createOpaqueToken, createPairCode, HANDOFF_TTL_MS, hashToken, isSafeOpenUrl, normalizePairCode, PAIR_TTL_MS, type ReceiverRole, validateLabel, validatePayload } from "./protocol";
import { handleMobileReleaseAdmin, MOBILE_RELEASE_ADMIN_PATH, type MobileReleaseAdminEnv } from "./mobile-release-admin";
import { evaluateMobileRelease } from "./mobile-release-policy";
import { readMobileReleasePolicy } from "./mobile-release-policy-store";
import { claimPairCollection, collectRetiredPair, expireRetiredPairReceipts, retiredPairCandidates } from "./pair-collection";
import { expireIdleMobileEnrollments } from "./mobile-enrollment-retention";
import { retiredPairForCredential } from "./retired-pair";
import { pairStorageAtCapacity } from "./pair-storage-budget";
import { hasPairAdmissionProof, verifyPairAdmissionProof, type VerifiedPairAdmissionProof } from "./pair-admission-proof";
import { invitationDigest, isUsablePairInvitation, readPairInvitationRequirement } from "./pair-invitation-store";
import { handlePairInvitationAdmin, PAIR_INVITATION_ADMIN_PATH } from "./pair-invitation-admin";
import { handleHistoricalPairRetention, HISTORICAL_PAIR_RETENTION_PATH, type HistoricalPairDisposition,
  type HistoricalPairMode } from "./historical-pair-retention-admin";
import { drainLegacyWebSockets } from "./web-socket-legacy-rollout";
import { claimWebSocketRetirements, releaseWebSocket, reserveWebSocket, scheduleWebSocketRetirement, webSocketRoomLimit, webSocketSource } from "./web-socket-leases";
import { approvedPushEndpoint, deliverHandoffPush, PUSH_DELIVERY_MS, sendHandoffPush, type DeliveryChannel } from "./push";

import {
  claimAdmissionSlot, claimRoomReconciliations, clearRetiredAdmissionSlots, confirmAdmissionSlot,
  persistReservedRevocation, readAdmissionSlot, readAdmissionState, readRoomInitialization,
  requestReservedRoomRevocation, reservePendingWebPair, settleRoomInitialization, type AdmissionSlot, type AdmissionSlotLookup, type RoomInitialization,
} from "./pair-admission";

type Env = MobileReleaseAdminEnv & {
  ASSETS: Fetcher;
  PAIR_DO: DurableObjectNamespace<PairingRoom>;
  APPROVED_CHROME_EXTENSION_ID?: string;
  CONNECTOR_RUNTIME_V2?: string;
  PAIR_CREATION_PAUSED?: string;
  PAIR_ADMISSION_PROTOTYPE?: string;
  PAIR_COLLECTION_ENABLED?: string;
  PAIR_REQUIRE_ATTEMPT_ID?: string;
  PAIR_MOBILE_EXPIRY_ENABLED?: string;
  WEB_SOCKET_LEGACY_DRAIN?: string;
  PAIRING_TURNSTILE_SITE_KEY?: string;
  PAIRING_TURNSTILE_SECRET?: string;
  PAIRING_TURNSTILE_HOSTNAME?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
};

type SessionReceiver = {
  id: string;
  tokenHash: string;
  label: string;
  confirmed: boolean;
};

type PairSession = {
  code: string;
  phrase: string;
  expiresAt: number;
  status: "pending" | "paired" | "expired" | "revoked";
  web: SessionReceiver;
  mobile?: SessionReceiver;
  persistingPair?: boolean;
  pairRetryCount?: number;
  pairRetryAt?: number;
  revokeRequestedAt?: number;
  revokeRequestedBy?: ReceiverRole;
  revokeRetryDelayMs?: number;
  revokePersisted?: boolean;
  connectorHeartbeatWrites?: { extensionId: string; at: number }[];
};

type HandoffEvent = {
  id: string;
  data: string;
  createdAt: number;
  expiresAt: number;
  acknowledgedAt?: number;
};

type PushSubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

type ConnectorRecord = {
  id: string;
  receiver_id: string;
  token_hash: string;
  extension_id: string;
  label: string;
};

type ConnectorAttachment = {
  role: "connector";
  connectorId: string;
  receiverId?: string;
  extensionId?: string;
  activityAt?: number;
  heartbeatAttemptAt?: number;
};

type WebAttachment = { role: "web"; leaseId?: string; code?: string };

const CONNECTOR_LINK_TTL_MS = 60_000;
const CONNECTOR_HEARTBEAT_WINDOW_MS = 60_000;
const MAX_CONNECTOR_HEARTBEAT_WRITES_PER_ROOM = 4;
const MAX_STRICT_CONNECTOR_SOCKETS_PER_ROOM = 8;
// A reconnect can overlap the socket that Chrome is replacing.
const MAX_OPEN_SOCKETS_PER_CONNECTOR = 2;
const CONNECTOR_IDLE_TIMEOUT_MS = 150_000;
const CONNECTOR_ACTIVITY_INTERVAL_MS = 15_000;
const CONNECTOR_HEARTBEAT_CHECK_INTERVAL_MS = 15_000;
const CONNECTOR_PROTOCOL_PREFIX = "qr-scan.";
const CONNECTOR_LINK_PROTOCOL = "chrome-runtime";
const CONNECTOR_LINK_PREFIX = "runtime.";
const CONNECTOR_CONNECTION_ACTIONS = new Set(["connector-link", "connector-health", "connector-events", "connector-ws"]);
const MAX_HANDOFF_REQUEST_BYTES = 32 * 1024;
const MAX_PENDING_HANDOFFS = 64;
const MAX_ACTIVE_PAIRINGS = 20;
const RATE_WINDOW_MS = 60_000;
const PAIR_PERSIST_RETRY_MS = 5_000;
const MAX_PAIR_PERSIST_ATTEMPTS = 5;
const EXPIRED_PAIR_RETENTION_MS = 24 * 60 * 60 * 1000;
const maxHistoricalRoomReferences = 8192;
const historicalSessionFields = new Set(["code", "phrase", "expiresAt", "status", "web"]);
const historicalWebFields = new Set(["id", "tokenHash", "label", "confirmed"]);
const historicalEventFields = new Set(["id", "data", "createdAt", "expiresAt", "acknowledgedAt"]);
const knownLinkedSessionFields = new Set([
  ...historicalSessionFields, "mobile", "persistingPair", "pairRetryCount", "pairRetryAt", "revokeRequestedAt",
  "revokeRequestedBy", "revokeRetryDelayMs", "revokePersisted", "connectorHeartbeatWrites",
]);
const PAIR_REVOKE_RETRY_MS = 5_000;
const PAIR_COLLECTION_GRACE_MS = 30 * 24 * 60 * 60_000;
const PAIR_RECEIPT_TTL_MS = 7 * 24 * 60 * 60_000;
const PAIR_COLLECTION_RETRY_MS = 15 * 60_000;
const MAX_PAIR_REVOKE_RETRY_MS = 15 * 60_000;
const REVOKE_PERSISTED_HEADER = "x-qr-internal-revoke-persisted";
const PAIR_ADMISSION_PROTOCOL = "reserved-pair-v1";
const MAX_RETAINED_HANDOFFS = 256;
const MAX_HANDOFF_QUEUE_BYTES = 1024 * 1024;
const MAX_WEB_PUSH_CHANNELS = 4;

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

// null preserves legacy compatibility; an invalid configured ID in strict
// mode matches no extension.
function approvedConnectorExtension(env: Env): string | null {
  if (env.CONNECTOR_RUNTIME_V2 === "false") return null;
  if (env.CONNECTOR_RUNTIME_V2 !== "true") return "";
  const extensionId = env.APPROVED_CHROME_EXTENSION_ID ?? "";
  return isExtensionId(extensionId) ? extensionId : "";
}

function pairingCreationPaused(env: Env): boolean {
  return env.PAIR_CREATION_PAUSED === "true";
}

function pairingCreationUnavailable() {
  return json({ error: "try_again" }, 503);
}

async function mobileReleaseDecision(env: Env) {
  if (env.MOBILE_RELEASE_CONTROL_ENABLED !== "true") return { status: "allowed", revision: null } as const;
  try {
    return evaluateMobileRelease(await readMobileReleasePolicy(env.DB), null, Date.now());
  } catch {
    return { status: "mobile_release_policy_unavailable" } as const;
  }
}

type MobileReleaseDecision = Awaited<ReturnType<typeof mobileReleaseDecision>>;

function mobileReleaseDenial(policy: Exclude<MobileReleaseDecision, { status: "allowed" }>): Response {
  return json({ error: policy.status, ...("revision" in policy ? { revision: policy.revision } : {}) },
    policy.status === "mobile_update_required" ? 403 : 503);
}

async function rejectMobileRelease(env: Env): Promise<Response | null> {
  if (env.MOBILE_RELEASE_CONTROL_ENABLED !== "true") return null;
  const policy = await mobileReleaseDecision(env);
  return policy.status === "allowed" ? null : mobileReleaseDenial(policy);
}

export class PairingRoom extends DurableObject<Env> {
  private readonly attemptsKey = "attempts";
  private readonly sessionKey = "pair-session";
  private readonly eventsKey = "handoff-events";
  private pairingWrite: Promise<PairSession | null> | null = null;
  private revocationWrite: Promise<boolean> | null = null;
  private activeAlarms = 0;
  private readonly pendingWebSockets = new Set<string>();
  private checkedLegacyWebSockets = false;

  override async fetch(request: Request) {
    this.closeLegacyWebSockets();
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname.startsWith("/peer/")) {
      const policy = await mobileReleaseDecision(this.env);
      if (policy.status !== "allowed") return mobileReleaseDenial(policy);
      return this.ctx.blockConcurrencyWhile(() => peerRoom(this.ctx, this.env, request, policy.revision));
    }
    if (request.method === "POST" && url.pathname === "/retire-web-socket") {
      const owner = await request.json<{ id: string; code: string }>();
      return this.retireWebSocket(owner.id, owner.code);
    }
    if (request.method === "POST" && url.pathname === "/check-legacy-web-sockets"
        && this.env.WEB_SOCKET_LEGACY_DRAIN === "true") {
      const settled = this.ctx.getWebSockets("web").every(socket => {
        const attachment = socket.deserializeAttachment() as WebAttachment | null;
        return socket.readyState === WebSocket.CLOSED || Boolean(attachment?.leaseId);
      });
      return new Response(null, { status: settled ? 204 : 409 });
    }
    if (url.pathname === "/rate" && request.method === "POST") return this.rateLimit();

    if (request.method === "GET" && url.pathname === "/status") return this.status(request);
    if (request.method === "GET" && url.pathname === "/legacy-pair-storage") return this.legacyPairStorage();
    if (request.method === "GET" && url.pathname === "/events") return this.events(request);
    if (request.method === "GET" && (url.pathname === "/ws" || url.pathname === "/connector-ws")) return this.socket(request);

    const body = await request.json<Record<string, unknown>>().catch(() => null);
    if (!body) return json({ error: "invalid_request" }, 400);
    if (request.method === "POST" && url.pathname === "/verified-peer-link") {
      return this.ctx.blockConcurrencyWhile(async () => {
        const allowed = await this.verifiedPeerLink(body);
        return new Response(null, { status: allowed ? 204 : 409 });
      });
    }
    if (request.method === "POST" && url.pathname === "/create") return this.create(body);
    if (request.method === "POST" && url.pathname === "/retire-closed-pair" && pairCollectionEnabled(this.env)) {
      const { code, webId, mobileId } = body;
      if (typeof code !== "string" || typeof webId !== "string" || typeof mobileId !== "string") {
        return json({ error: "invalid_pair" }, 400);
      }
      return this.preparePairCollection(code, webId, mobileId);
    }
    if (request.method === "POST" && url.pathname === "/initialize-reserved-pair") return this.writeReservedRoom(body, "paired");
    if (request.method === "POST" && url.pathname === "/revoke-reserved-room") return this.writeReservedRoom(body, "revoked");
    if (request.method === "POST" && url.pathname === "/revoke-settled-reservation") {
      if (this.env.PAIR_ADMISSION_PROTOTYPE !== "true") return json({ error: "not_found" }, 404);
      const { webId, mobileId } = body;
      if (typeof webId !== "string" || typeof mobileId !== "string") return json({ error: "invalid_pair" }, 400);
      return this.revoke(body, { webId, mobileId });
    }
    if (request.method === "POST" && url.pathname === "/claim") return this.claim(body);
    if (request.method === "POST" && url.pathname === "/confirm") return this.confirm(body);
    if (request.method === "POST" && url.pathname === "/revoke") return this.revoke(body);
    if (request.method === "POST" && url.pathname === "/disconnect-connectors") return this.disconnectConnectors();
    if (request.method === "POST" && url.pathname === "/handoffs") return this.createHandoff(body);
    if (request.method === "POST" && url.pathname === "/ack") return this.acknowledgeHandoff(request, body);
    if (request.method === "POST" && url.pathname === "/handoff-status") return this.handoffStatus(body);
    return json({ error: "not_found" }, 404);
  }

  override async alarm() {
    if (await this.ctx.storage.get("peer-target")) {
      return this.ctx.blockConcurrencyWhile(() => peerAlarm(this.ctx, this.env, revision => this.canDeliverHandoff(revision)));
    }
    this.closeLegacyWebSockets();
    this.activeAlarms += 1;
    try {
      await this.handleAlarm();
    } finally {
      this.activeAlarms -= 1;
    }
  }

  private async handleAlarm() {
    const now = Date.now();
    const { session, expired, reclaimable, rateExpired } = await this.ctx.storage.transaction(async (transaction) => {
      const attempts = await transaction.get<number[]>(this.attemptsKey);
      if (attempts) {
        const deadline = Math.max(...attempts) + RATE_WINDOW_MS;
        if (deadline > now) await transaction.setAlarm(deadline);
        return { session: null, expired: false, reclaimable: false, rateExpired: deadline <= now };
      }
      const session = await transaction.get<PairSession>(this.sessionKey) ?? null;
      const expired = session?.status === "pending" && !session.persistingPair && session.expiresAt <= now;
      if (expired && session) {
        session.status = "expired";
        await transaction.put(this.sessionKey, session);
      }
      const reclaimable = this.isReclaimableSession(session, now);
      const current = await transaction.get<HandoffEvent[]>(this.eventsKey);
      const eventState = this.historicalEventState(current, now);
      const events = eventState === "live_events" && current ? current.filter(event => event.expiresAt > now) : [];
      if (eventState === "expired_events") await transaction.delete(this.eventsKey);
      else if (eventState === "live_events" && current && events.length !== current.length) {
        await transaction.put(this.eventsKey, events);
      }
      if (!session?.persistingPair && session?.revokeRequestedAt === undefined) {
        const next = this.nextAlarm(reclaimable ? null : session, events);
        if (next !== null) await transaction.setAlarm(next);
      }
      return { session, expired, reclaimable, rateExpired: false };
    });
    if (rateExpired) {
      await this.reclaimExpiredKey(this.attemptsKey, async () => {
        const attempts = await this.ctx.storage.get<number[]>(this.attemptsKey);
        const boundary = Date.now() - RATE_WINDOW_MS;
        return attempts !== undefined && attempts.every((timestamp) => timestamp <= boundary);
      });
    }
    if (reclaimable && session) {
      await this.reclaimExpiredKey(this.sessionKey, async () => {
        const current = await this.getSession();
        return current?.web.id === session.web.id && this.isReclaimableSession(current, Date.now());
      });
    }
    if (expired) this.broadcast({ type: "expired" });
    if (session?.persistingPair) {
      await this.finishPairing(session).catch(() => {});
    }
    if (session?.status === "revoked" && session.revokeRequestedAt !== undefined && !session.revokePersisted) {
      try {
        // A confirmed generation mismatch stays pending for reconciliation;
        // an unknown result is retried at the next durable deadline.
        await this.finishRevocation(session);
      } catch {
        await this.ctx.storage.transaction(async (transaction) => {
          const current = await transaction.get<PairSession>(this.sessionKey);
          if (current?.status !== "revoked" || current.web.id !== session.web.id
            || current.revokePersisted || current.revokeRequestedAt !== session.revokeRequestedAt) return;
          current.revokeRetryDelayMs = Math.min(
            (current.revokeRetryDelayMs ?? PAIR_REVOKE_RETRY_MS) * 2, MAX_PAIR_REVOKE_RETRY_MS
          );
          await transaction.put(this.sessionKey, current);
          await transaction.setAlarm(Date.now() + current.revokeRetryDelayMs);
        });
      }
    }
  }

  private isReclaimableSession(session: PairSession | null, now: number): boolean {
    return session?.status === "expired" && !session.mobile && !session.persistingPair
      && session.expiresAt + EXPIRED_PAIR_RETENTION_MS <= now;
  }

  private historicalRetentionDeadline(session: PairSession | null | undefined, now: number): number | null {
    if ((session?.status !== "pending" && session?.status !== "expired")
      || !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= 0 || session.expiresAt > now
      || session.web?.confirmed !== false || session.mobile || session.persistingPair
      || session.pairRetryAt !== undefined || session.pairRetryCount !== undefined
      || session.revokeRequestedAt !== undefined || session.revokeRequestedBy !== undefined
      || session.revokeRetryDelayMs !== undefined || session.revokePersisted !== undefined) return null;
    return session.status === "pending" ? now : Math.max(now, session.expiresAt + EXPIRED_PAIR_RETENTION_MS);
  }

  async inspectHistoricalRetention(mode: HistoricalPairMode): Promise<HistoricalPairDisposition> {
    if (mode === "diagnose") return this.diagnoseHistoricalRetention();
    if (mode === "cleanup-events") return this.cleanupHistoricalEvents();
    if (mode === "cleanup-unlinked" || mode === "cleanup-expired-claim") {
      return this.cleanupHistoricalSession(mode === "cleanup-expired-claim");
    }
    const records = await this.ctx.storage.list({ limit: 2 });
    if (records.size === 0) return "empty";
    if (records.size === 1 && Array.isArray(records.get(this.attemptsKey))) return "rate";

    const session = records.get(this.sessionKey) as PairSession | undefined;
    if (!session || typeof session.code !== "string" || normalizePairCode(session.code) !== session.code
      || !this.ctx.id.equals(this.env.PAIR_DO.idFromName(`pair:${session.code}`))) return "unknown";
    if (!this.historicalRoomIsIdle() || this.historicalRetentionDeadline(session, Date.now()) === null) {
      return "protected";
    }
    if (records.size !== 1 || !this.hasKnownHistoricalShape(session)) return "unknown";

    const state = await this.readHistoricalRoomReferences(session);
    if (!state) return "unavailable";
    if (state.retained) return "protected";
    if (mode === "schedule" && (state.ready !== 1 || this.env.PAIR_ADMISSION_PROTOTYPE !== "true")) {
      return "unavailable";
    }

    return this.ctx.storage.transaction(async transaction => {
      if (!this.historicalRoomIsIdle()) return "protected";
      const currentRecords = await transaction.list({ limit: 2 });
      if (currentRecords.size === 0) return "empty";
      const current = currentRecords.get(this.sessionKey) as PairSession | undefined;
      if (!current || currentRecords.size !== 1 || !this.hasKnownHistoricalShape(current)) return "unknown";
      const deadline = this.historicalRetentionDeadline(current, Date.now());
      if (deadline === null || current.code !== session.code || current.expiresAt !== session.expiresAt
        || current.web.id !== session.web.id || current.web.tokenHash !== session.web.tokenHash) return "protected";
      if (await transaction.getAlarm() !== null) return "scheduled";
      if (mode === "inspect") return "eligible";
      if (!this.historicalRoomIsIdle()) return "protected";
      await transaction.setAlarm(deadline);
      return "scheduled";
    });
  }

  private async readHistoricalRoomReferences(session: PairSession) {
    const webHash = typeof session.web.tokenHash === "string" ? session.web.tokenHash : null;
    const mobileId = typeof session.mobile?.id === "string" ? session.mobile.id : null;
    const mobileHash = typeof session.mobile?.tokenHash === "string" ? session.mobile.tokenHash : null;
    return this.env.DB.prepare(`
      SELECT
        EXISTS (SELECT 1 FROM receivers WHERE id = ?2)
          OR EXISTS (SELECT 1 FROM pairings WHERE id = ?1)
          OR EXISTS (SELECT 1 FROM pair_admission_slots WHERE code = ?1)
          OR EXISTS (SELECT 1 FROM pair_admission_room_initializations WHERE code = ?1)
          OR EXISTS (SELECT 1 FROM retired_pair_receipts WHERE code = ?1)
          OR EXISTS (SELECT 1 FROM web_socket_leases WHERE code = ?1) AS retained,
        EXISTS (SELECT 1 FROM pair_admission_state WHERE singleton = 1 AND enabled = 1)
          AND EXISTS (SELECT 1 FROM pair_invitation_policy WHERE singleton = 1 AND required = 1)
          AND EXISTS (SELECT 1 FROM mobile_enrollment_retention
            WHERE singleton = 1 AND legacy_claims_closed = 1 AND legacy_drained_at > 0)
            AS ready,
        EXISTS (SELECT 1 FROM pairings WHERE id = ?1 AND revoked_at IS NULL) AS active,
        EXISTS (SELECT 1 FROM receivers WHERE id = ?3) AS mobile_registered,
        (SELECT CASE
          WHEN p.revoked_at IS NULL AND w.revoked_at IS NULL AND m.revoked_at IS NULL THEN 'linked'
          WHEN p.revoked_at IS NOT NULL AND w.revoked_at IS NOT NULL THEN 'retired'
        END FROM pairings p
          JOIN receivers w ON w.id = p.web_receiver_id AND w.kind = 'web' AND w.token_hash = ?4
          JOIN receivers m ON m.id = p.mobile_receiver_id AND m.kind = 'mobile' AND m.token_hash = ?5
          WHERE p.id = ?1 AND p.web_receiver_id = ?2 AND p.mobile_receiver_id = ?3) AS settled
    `).bind(session.code, session.web.id, mobileId, webHash, mobileHash)
      .first<{ retained: number; ready: number; active: number; mobile_registered: number; settled: "linked" | "retired" | null }>();
  }

  private async diagnoseHistoricalRetention(): Promise<HistoricalPairDisposition> {
    // Read storage and alarm in one snapshot. The D1 join is an observation;
    // scheduling still checks the live room independently.
    const { records, alarm } = await this.ctx.storage.transaction(async transaction => ({
      records: await transaction.list({ limit: 4 }),
      alarm: await transaction.getAlarm(),
    }));
    if (records.size === 0) return alarm === null && this.historicalRoomIsIdle() ? "empty" : "busy";
    const attempts = records.get(this.attemptsKey);
    if (records.size === 1 && Array.isArray(attempts) && attempts.every(Number.isSafeInteger)) return "rate";
    if ([...records.keys()].some(key => key !== this.sessionKey && key !== this.eventsKey)) return "unrecognized_storage";
    if (records.size === 1 && records.has(this.eventsKey)) {
      const events = this.historicalEventState(records.get(this.eventsKey));
      if (events === "unrecognized_storage") return events;
      const references = await this.readHistoricalEventReferences();
      if (!references) return "unavailable";
      if (references.active) return "active_inconsistent";
      if (references.retained) return "referenced_events";
      return this.historicalRoomIsIdle() && alarm === null ? events : "busy";
    }
    const session = records.get(this.sessionKey) as PairSession | undefined;
    if (session === undefined) return "unrecognized_storage";
    if (!session || typeof session.code !== "string" || normalizePairCode(session.code) !== session.code
      || typeof session.web?.id !== "string" || !session.web.id
      || !["pending", "expired", "paired", "revoked"].includes(session.status)) return "unrecognized_session";
    if (!this.ctx.id.equals(this.env.PAIR_DO.idFromName(`pair:${session.code}`))) return "mismatched_room";

    const state = await this.readHistoricalRoomReferences(session);
    if (!state) return "unavailable";
    if (session.persistingPair || session.pairRetryCount !== undefined || session.pairRetryAt !== undefined) {
      return "interrupted_confirmation";
    }
    if (session.revokeRequestedAt !== undefined || session.revokeRequestedBy !== undefined
      || session.revokeRetryDelayMs !== undefined || (session.status === "revoked" && session.revokePersisted === false)) {
      return "interrupted_revocation";
    }
    if (this.hasConfirmedHistoricalLink(session)) {
      if (session.status === "paired" && state.settled === "linked" && session.revokePersisted !== true) return "linked";
      if (session.status === "revoked" && state.settled === "retired") return "retired";
    }
    if (!this.historicalRoomIsIdle()) return "busy";
    if (session.status === "pending" && session.expiresAt > Date.now()) return "pending";
    if (state.active) return "active_inconsistent";
    if (!state.retained && session.status === "revoked" && session.revokePersisted === true) return "terminal_without_reference";
    if (!state.retained && session.mobile && (session.status === "pending" || session.status === "expired")
      && Number.isSafeInteger(session.expiresAt) && session.expiresAt <= Date.now()) {
      const now = Date.now();
      if (state.mobile_registered) return "expired_claim_registered";
      if (alarm !== null) return "expired_claim_alarm";
      if (session.expiresAt + EXPIRED_PAIR_RETENTION_MS > now) return "expired_claim_grace";
      if (session.web.confirmed === true || session.mobile.confirmed === true) return "expired_claim_confirmed";
      const events = records.get(this.eventsKey);
      if (Array.isArray(events) && events.length > 0
        && this.historicalEventState(events, now) !== "unrecognized_storage") return "expired_claim_events";
      return this.expiredHistoricalClaim(records, now) ? "expired_abandoned_claim" : "expired_claim_unknown_shape";
    }
    if (state.retained || session.mobile || session.status === "paired" || session.status === "revoked") return "uncertain";
    if (records.size !== 1) {
      if (this.unlinkedHistoricalSession(records, Date.now()) && alarm === null) return "expired_unlinked_session";
      const events = records.get(this.eventsKey);
      if (Array.isArray(events) && events.length && this.historicalEventState(events) === "expired_events") {
        return "session_with_expired_events";
      }
      return "session_with_events";
    }
    if (!this.hasKnownHistoricalShape(session) || this.historicalRetentionDeadline(session, Date.now()) === null) {
      return "unrecognized_session";
    }
    return alarm === null ? "eligible" : "scheduled";
  }

  private historicalEventState(
    value: unknown,
    now = Date.now(),
  ): "expired_events" | "live_events" | "unrecognized_storage" {
    if (!Array.isArray(value) || !value.every((event: HandoffEvent | null) => event && typeof event === "object"
      && typeof event.id === "string" && typeof event.data === "string"
      && Number.isSafeInteger(event.createdAt) && event.createdAt > 0
      && Number.isSafeInteger(event.expiresAt) && event.expiresAt > event.createdAt
      && Object.keys(event).every(key => historicalEventFields.has(key))
      && (event.acknowledgedAt === undefined || Number.isSafeInteger(event.acknowledgedAt)))) {
      return "unrecognized_storage";
    }
    return value.every((event: HandoffEvent) => event.expiresAt <= now) ? "expired_events" : "live_events";
  }

  private async readHistoricalEventReferences() {
    const [gate, rooms] = await this.env.DB.batch<{ ready?: number; code?: string; active?: number }>([
      this.env.DB.prepare(`
        SELECT EXISTS (SELECT 1 FROM pair_admission_state WHERE singleton = 1 AND enabled = 0)
          AND EXISTS (SELECT 1 FROM pair_invitation_policy WHERE singleton = 1 AND required = 1)
          AND EXISTS (SELECT 1 FROM mobile_enrollment_retention WHERE singleton = 1 AND legacy_claims_closed = 1)
          AND NOT EXISTS (SELECT 1 FROM pair_admission_slots WHERE receiver_id IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM pair_admission_room_initializations) AS ready
      `),
      this.env.DB.prepare(`
        SELECT id AS code, revoked_at IS NULL AS active FROM pairings
        UNION SELECT code, 0 FROM pair_admission_slots WHERE code IS NOT NULL
        UNION SELECT code, 0 FROM pair_admission_room_initializations
        UNION SELECT code, 0 FROM retired_pair_receipts
        UNION SELECT code, 0 FROM web_socket_leases
        LIMIT ?1
      `).bind(maxHistoricalRoomReferences + 1),
    ]);
    if (!rooms || !gate?.results[0] || rooms.results.length > maxHistoricalRoomReferences || gate.results.length !== 1
      || rooms.results.some(row => typeof row.code !== "string" || normalizePairCode(row.code) !== row.code)) return null;
    const related = rooms.results.filter(row => this.ctx.id.equals(this.env.PAIR_DO.idFromName(`pair:${row.code}`)));
    return { ready: gate.results[0].ready === 1, retained: related.length > 0, active: related.some(row => row.active === 1) };
  }

  private async cleanupHistoricalEvents(): Promise<HistoricalPairDisposition> {
    if (this.env.PAIR_ADMISSION_PROTOTYPE !== "true") return "unavailable";
    const oldRecords = await this.ctx.storage.list({ limit: 2 });
    if (oldRecords.size === 0) return "empty";
    if (oldRecords.size !== 1 || !oldRecords.has(this.eventsKey)) return "protected";
    const initial = this.historicalEventState(oldRecords.get(this.eventsKey));
    if (initial !== "expired_events") return initial;
    const references = await this.readHistoricalEventReferences();
    if (!references?.ready) return "unavailable";
    if (references.retained) return "protected";

    // An event-only room is unavailable to reserved admission until this
    // transaction removes its only key. Recheck the live room before writing.
    return this.ctx.storage.transaction(async transaction => {
      if (!this.historicalRoomIsIdle() || await transaction.getAlarm() !== null) return "busy";
      const records = await transaction.list({ limit: 2 });
      if (records.size === 0) return "empty";
      if (records.size !== 1 || !records.has(this.eventsKey)) return "protected";
      const current = this.historicalEventState(records.get(this.eventsKey));
      if (current !== "expired_events") return current;
      if (!this.historicalRoomIsIdle()) return "busy";
      await transaction.delete(this.eventsKey);
      return "cleared";
    });
  }

  private unlinkedHistoricalSession(records: Map<string, unknown>, now: number): PairSession | null {
    const events = records.get(this.eventsKey);
    if (records.size !== 2 || !Array.isArray(events) || events.length !== 0) return null;
    const session = records.get(this.sessionKey) as PairSession | undefined;
    if (!session || typeof session.code !== "string" || normalizePairCode(session.code) !== session.code
      || !this.ctx.id.equals(this.env.PAIR_DO.idFromName(`pair:${session.code}`))
      || !this.hasKnownHistoricalShape(session) || this.historicalRetentionDeadline(session, now) === null
      || session.expiresAt + EXPIRED_PAIR_RETENTION_MS > now) return null;
    return session;
  }

  private expiredHistoricalClaim(records: Map<string, unknown>, now: number): PairSession | null {
    const session = records.get(this.sessionKey) as PairSession | undefined;
    if (!session?.mobile || session.mobile.id === session.web?.id || !this.isHistoricalReceiver(session.mobile)
      || session.mobile.confirmed !== false || records.size !== (records.has(this.eventsKey) ? 2 : 1)) return null;
    const events = records.get(this.eventsKey);
    if (records.has(this.eventsKey) && (!Array.isArray(events) || events.length !== 0)) return null;
    const { mobile: _mobile, ...unclaimed } = session;
    // The unclaimed shape excludes all confirmation/revocation work markers.
    if (typeof session.code !== "string" || normalizePairCode(session.code) !== session.code
      || !this.ctx.id.equals(this.env.PAIR_DO.idFromName(`pair:${session.code}`))
      || !this.hasKnownHistoricalShape(unclaimed) || this.historicalRetentionDeadline(unclaimed, now) === null
      || session.expiresAt + EXPIRED_PAIR_RETENTION_MS > now) return null;
    return session;
  }

  private async cleanupHistoricalSession(claimed: boolean): Promise<HistoricalPairDisposition> {
    const findSession = (records: Map<string, unknown>) => claimed
      ? this.expiredHistoricalClaim(records, Date.now()) : this.unlinkedHistoricalSession(records, Date.now());
    if (this.env.PAIR_ADMISSION_PROTOTYPE !== "true") return "unavailable";
    const previous = await this.ctx.storage.list({ limit: 3 });
    if (!previous.size) return "empty";
    const session = findSession(previous);
    if (!session) return "protected";
    const [gate, references] = await Promise.all([
      this.readHistoricalEventReferences(),
      this.readHistoricalRoomReferences(session),
    ]);
    if (!gate?.ready || !references) return "unavailable";
    if (gate.retained || references.retained || (claimed && references.mobile_registered)) return "protected";

    return this.ctx.storage.transaction(async transaction => {
      if (!this.historicalRoomIsIdle() || await transaction.getAlarm() !== null) return "busy";
      const records = await transaction.list({ limit: 3 });
      if (!records.size) return "empty";
      const current = findSession(records);
      if (!current || current.code !== session.code || current.expiresAt !== session.expiresAt
        || current.status !== session.status || current.phrase !== session.phrase
        || current.web.id !== session.web.id || current.web.tokenHash !== session.web.tokenHash
        || current.web.label !== session.web.label
        || current.mobile?.id !== session.mobile?.id || current.mobile?.tokenHash !== session.mobile?.tokenHash
        || current.mobile?.label !== session.mobile?.label) return "protected";
      if (!this.historicalRoomIsIdle()) return "busy";
      await transaction.delete([this.sessionKey, this.eventsKey]);
      return "cleared";
    });
  }

  private historicalRoomIsIdle(): boolean {
    return !this.activeAlarms && !this.pairingWrite && !this.revocationWrite && !this.pendingWebSockets.size
      && this.ctx.getWebSockets().every(socket => socket.readyState === WebSocket.CLOSED);
  }

  private isHistoricalReceiver(receiver: SessionReceiver | undefined): receiver is SessionReceiver {
    return Boolean(receiver && typeof receiver.id === "string" && receiver.id
      && typeof receiver.tokenHash === "string" && /^[a-f0-9]{64}$/.test(receiver.tokenHash)
      && typeof receiver.label === "string" && Object.keys(receiver).every(key => historicalWebFields.has(key)));
  }

  private hasKnownHistoricalShape(session: PairSession): boolean {
    return typeof session.phrase === "string" && this.isHistoricalReceiver(session.web)
      && Object.keys(session).every(key => historicalSessionFields.has(key));
  }

  // Internal only. A persisted pair may precede the final room write.
  private async verifiedPeerLink(expected: Record<string, unknown>) {
    if (this.pairingWrite || this.revocationWrite) return false;
    const session = await this.ctx.storage.get<PairSession>(this.sessionKey);
    if (!session || session.status !== "paired" || !session.web || !session.mobile
      || typeof session.code !== "string" || normalizePairCode(session.code) !== session.code
      || !this.ctx.id.equals(this.env.PAIR_DO.idFromName(`pair:${session.code}`))
      || session.code !== expected['code'] || session.web.id !== expected['webId']
      || session.mobile.id !== expected['mobileId'] || !this.hasConfirmedHistoricalLink(session)
      || session.persistingPair || session.pairRetryCount !== undefined || session.pairRetryAt !== undefined
      || session.revokeRequestedAt !== undefined || session.revokeRequestedBy !== undefined
      || session.revokeRetryDelayMs !== undefined || session.revokePersisted !== undefined) return false;
    const row = await this.env.DB.prepare(`
      SELECT 1 AS verified FROM pairings p
      JOIN receivers w ON w.id = p.web_receiver_id AND w.kind = 'web' AND w.revoked_at IS NULL
      JOIN receivers m ON m.id = p.mobile_receiver_id AND m.kind = 'mobile' AND m.revoked_at IS NULL
      WHERE p.id = ?1 AND p.revoked_at IS NULL
        AND w.id = ?2 AND m.id = ?3 AND w.token_hash = ?4 AND m.token_hash = ?5
        AND NOT EXISTS (SELECT 1 FROM pair_admission_slots WHERE code = p.id)
        AND NOT EXISTS (SELECT 1 FROM pair_admission_room_initializations WHERE code = p.id)
        AND NOT EXISTS (SELECT 1 FROM retired_pair_receipts WHERE code = p.id)
    `).bind(session.code, session.web.id, session.mobile.id, session.web.tokenHash, session.mobile.tokenHash)
      .first<{ verified: number }>();
    return row?.verified === 1;
  }

  private hasConfirmedHistoricalLink(session: PairSession): boolean {
    const { web, mobile } = session;
    return Number.isSafeInteger(session.expiresAt) && session.expiresAt > 0 && typeof session.phrase === "string"
      && Object.keys(session).every(key => knownLinkedSessionFields.has(key))
      && [web, mobile].every(receiver => receiver?.confirmed === true && typeof receiver.id === "string"
        && Boolean(receiver.id) && typeof receiver.tokenHash === "string" && /^[a-f0-9]{64}$/.test(receiver.tokenHash)
        && typeof receiver.label === "string" && Object.keys(receiver).every(key => historicalWebFields.has(key)));
  }

  private async rearmHistoricalRetention(authenticatedWeb: SessionReceiver): Promise<void> {
    // Storage can report no scheduled alarm while the handler is running.
    if (this.activeAlarms > 0) return;
    await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get<PairSession>(this.sessionKey);
      const deadline = this.historicalRetentionDeadline(current, Date.now());
      if (deadline === null || current?.web?.id !== authenticatedWeb.id
        || current.web.tokenHash !== authenticatedWeb.tokenHash) return;
      if (await transaction.get(this.attemptsKey) !== undefined
        || await transaction.get(this.eventsKey) !== undefined
        || await transaction.getAlarm() !== null || this.activeAlarms > 0) return;
      await transaction.setAlarm(deadline);
    });
  }

  private async reclaimExpiredKey(key: string, isStillExpired: () => Promise<boolean>): Promise<void> {
    const result = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        if (!await isStillExpired()) return null;

        // New state and its alarm are written together. Hold the storage-only
        // concurrency block between checking them and deleting storage.
        const storage = this.ctx.storage;
        const keys = await storage.list({ limit: 2 });
        if (keys.size === 1 && keys.has(key) && await storage.getAlarm() === null) {
          await storage.deleteAll();
        } else {
          await storage.delete(key);
        }
        return null;
      } catch (error) {
        return { error };
      }
    });
    if (result) throw result.error;
  }

  private async rateLimit() {
    const now = Date.now();
    const allowed = await this.ctx.storage.transaction(async (transaction) => {
      const values = (await transaction.get<number[]>(this.attemptsKey)) ?? [];
      const attempts = values.filter((timestamp) => timestamp > now - RATE_WINDOW_MS);
      const accepted = attempts.length < 20;
      if (accepted) attempts.push(now);
      if (accepted || attempts.length !== values.length) {
        await transaction.put(this.attemptsKey, attempts);
      }
      if (accepted || await transaction.getAlarm() === null) {
        await transaction.setAlarm(Math.max(...attempts) + RATE_WINDOW_MS);
      }
      return accepted;
    });
    return allowed ? json({ ok: true }) : json({ error: "rate_limited" }, 429);
  }

  private async create(body: Record<string, unknown>) {
    const code = normalizePairCode(String(body['code'] ?? ""));
    if (!code) return json({ error: "invalid_code" }, 400);
    if (pairingCreationPaused(this.env) || this.env.PAIR_ADMISSION_PROTOTYPE === "true") return pairingCreationUnavailable();
    const retained = await this.env.DB.prepare(`
      SELECT 'closed' AS state FROM mobile_enrollment_retention WHERE singleton = 1 AND legacy_claims_closed = 1
      UNION ALL SELECT 'occupied' FROM pairings WHERE id = ?1
      UNION ALL SELECT 'occupied' FROM retired_pair_receipts WHERE code = ?1
      LIMIT 1
    `).bind(code).first<string>("state");
    if (retained === "closed") return pairingCreationUnavailable();
    if (retained) return json({ error: "code_in_use" }, 409);

    const token = createOpaqueToken();
    const session: PairSession = {
      code,
      phrase: createConfirmationPhrase(),
      expiresAt: Date.now() + PAIR_TTL_MS,
      status: "pending",
      web: { id: crypto.randomUUID(), tokenHash: await hashToken(token), label: validateLabel(body['label'], "このブラウザ"), confirmed: false }
    };
    const created = await this.ctx.storage.transaction(async (transaction) => {
      if (pairingCreationPaused(this.env) || this.env.PAIR_ADMISSION_PROTOTYPE === "true") return "paused";
      const existing = await transaction.get<PairSession>(this.sessionKey);
      if (existing && (existing.status === "paired" || existing.status === "revoked" || existing.persistingPair
        || (existing.status === "pending" && existing.expiresAt > Date.now()))) return "occupied";
      await transaction.put(this.sessionKey, session);
      await transaction.setAlarm(session.expiresAt);
      return "created";
    });
    if (created === "paused") return pairingCreationUnavailable();
    if (created === "occupied") return json({ error: "code_in_use" }, 409);
    return json({ code, phrase: session.phrase, expiresAt: session.expiresAt, receiverId: session.web.id, attemptId: session.web.id, token });
  }

  private async preparePairCollection(code: string, webId: string, mobileId: string) {
    const settled = await this.ctx.blockConcurrencyWhile(async () => {
      if (this.activeAlarms !== 0 || this.pairingWrite || this.revocationWrite) return false;
      const current = await this.getSession();
      if (!current) {
        return (await this.ctx.storage.list({ limit: 1 })).size === 0
          && await this.ctx.storage.getAlarm() === null
          && this.ctx.getWebSockets().every(socket => socket.readyState === WebSocket.CLOSED);
      }
      if (current.code !== code || current.web.id !== webId || current.mobile?.id !== mobileId
          || current.status !== "revoked" || current.persistingPair
          || (current.revokeRequestedAt !== undefined && !current.revokePersisted)) return false;
      const sockets = this.ctx.getWebSockets().filter(socket => socket.readyState !== WebSocket.CLOSED);
      for (const socket of sockets) {
        if (socket.readyState === WebSocket.OPEN) socket.close(1001, "pair closed");
      }
      if (sockets.length !== 0) return false;
      return this.ctx.storage.transaction(async transaction => {
        const current = await transaction.get<PairSession>(this.sessionKey);
        if (!current || current.web.id !== webId || current.mobile?.id !== mobileId || current.status !== "revoked") return false;
        await transaction.delete([this.sessionKey, this.eventsKey]);
        await transaction.deleteAlarm();
        return true;
      });
    });
    return new Response(null, { status: settled ? 204 : 409 });
  }

  private async writeReservedRoom(body: Record<string, unknown>, status: "paired" | "revoked") {
    if (this.env.PAIR_ADMISSION_PROTOTYPE !== "true") return json({ error: "not_found" }, 404);
    const { code, slotId, generation, webId, mobileId } = body;
    if (typeof code !== "string" || typeof slotId !== "number" || !Number.isSafeInteger(slotId)
        || typeof generation !== "number" || !Number.isSafeInteger(generation)
        || typeof webId !== "string" || typeof mobileId !== "string") return json({ error: "invalid_pair" }, 400);
    const identity = { code, slotId, generation, webId, mobileId };
    const slot = await readRoomInitialization(this.env.DB, identity, status === "revoked");
    if (!slot?.mobileId || !slot.mobileHash || !slot.mobileLabel) return json({ error: "not_found" }, 404);
    const session: PairSession = {
      code, phrase: slot.phrase, expiresAt: slot.expiresAt, status,
      web: { id: slot.receiverId, tokenHash: slot.tokenHash, label: slot.label, confirmed: true },
      mobile: { id: slot.mobileId, tokenHash: slot.mobileHash, label: slot.mobileLabel, confirmed: true },
    };
    const initialized = await this.ctx.storage.transaction(async (transaction) => {
      const existing = await transaction.get<PairSession>(this.sessionKey);
      if (existing) {
        if (existing.code !== code || existing.web.id !== webId || existing.web.tokenHash !== slot.tokenHash
          || existing.mobile?.id !== mobileId || existing.mobile?.tokenHash !== slot.mobileHash) return false;
        if (status === "paired") return existing.status === "paired";
        if (existing.status === "revoked") return true;
        if (existing.status !== "paired") return false;
      } else if ((await transaction.list({ limit: 1 })).size > 0 || await transaction.getAlarm() !== null) {
        return false;
      }
      await transaction.put(this.sessionKey, session);
      if (status === "revoked") {
        await transaction.delete(this.eventsKey);
        await transaction.deleteAlarm();
      }
      return true;
    });
    if (initialized && status === "revoked") {
      for (const socket of this.ctx.getWebSockets()) socket.close(1000, "pair revoked");
    }
    return initialized ? json({ ...identity, status }) : json({ error: "pair_state_conflict" }, 409);
  }

  private async legacyPairStorage() {
    // An empty observation is local to this room and Worker version. It does
    // not certify that older writers or a committed D1 pair are absent.
    if (!pairingCreationPaused(this.env) && this.env.PAIR_ADMISSION_PROTOTYPE !== "true") {
      return pairingCreationUnavailable();
    }
    const state = await this.ctx.storage.transaction(async (transaction) => {
      if (await transaction.get(this.sessionKey) !== undefined) return "retained";
      const keys = await transaction.list({ limit: 1 });
      return keys.size > 0 || await transaction.getAlarm() !== null ? "unknown" : "empty";
    });
    return this.env.PAIR_ADMISSION_PROTOTYPE === "true"
      ? json({ state, admissionProtocol: PAIR_ADMISSION_PROTOCOL })
      : json({ state });
  }

  private async claim(body: Record<string, unknown>) {
    const session = await this.requirePendingSession();
    if (session instanceof Response) return session;
    if (session.mobile) return json({ error: "already_claimed" }, 409);
    const closed = await this.env.DB.prepare(
      "SELECT legacy_claims_closed FROM mobile_enrollment_retention WHERE singleton = 1",
    ).first<number>("legacy_claims_closed");
    if (closed === 1) return json({ error: "expired" }, 410);
    const existingId = typeof body['mobileReceiverId'] === "string" ? body['mobileReceiverId'] : "";
    const existingToken = typeof body['mobileToken'] === "string" ? body['mobileToken'] : "";
    let token: string;
    if (existingId || existingToken) {
      if (!existingId || !existingToken) return json({ error: "unauthorized" }, 401);
      const existing = await this.env.DB.prepare("SELECT id, token_hash, label FROM receivers WHERE id = ? AND kind = 'mobile' AND revoked_at IS NULL").bind(existingId).first<{ id: string; token_hash: string; label: string }>();
      if (!existing || existing.token_hash !== await hashToken(existingToken)) return json({ error: "unauthorized" }, 401);
      token = existingToken;
      session.mobile = { id: existing.id, tokenHash: existing.token_hash, label: existing.label, confirmed: false };
    } else {
      token = createOpaqueToken();
      session.mobile = { id: crypto.randomUUID(), tokenHash: await hashToken(token), label: validateLabel(body['label'], "このスマホ"), confirmed: false };
    }
    const mobile = session.mobile;
    const saved = await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get<PairSession>(this.sessionKey);
      if (current?.status !== "pending" || current.web.id !== session.web.id || current.expiresAt <= Date.now()) return "expired";
      if (current.mobile) return "already_claimed";
      current.mobile = mobile;
      await transaction.put(this.sessionKey, current);
      return "claimed";
    });
    if (saved !== "claimed") return json({ error: saved }, saved === "expired" ? 410 : 409);
    this.broadcast({ type: "claimed", phrase: session.phrase, mobileLabel: session.mobile.label });
    return json({ code: session.code, phrase: session.phrase, expiresAt: session.expiresAt, receiverId: session.mobile.id, attemptId: session.web.id, token });
  }

  private async confirm(body: Record<string, unknown>) {
    const stored = await this.getSession();
    if (!stored) return json({ error: "not_found" }, 404);
    const authenticated = await this.authorizeSessionReceiver(stored, body);
    if (!authenticated) return json({ error: "unauthorized" }, 401);
    if (body['role'] === "mobile") {
      const blocked = await rejectMobileRelease(this.env);
      if (blocked) return blocked;
    }
    if (attemptDoesNotMatch(this.env, body['attemptId'], stored.web.id)) {
      return json({ error: "pair_attempt_changed" }, 409);
    }
    const session = await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get<PairSession>(this.sessionKey);
      const receiver = body['role'] === "web" ? current?.web : current?.mobile;
      if (!current || current.web.id !== stored.web.id || receiver?.id !== authenticated.id) return null;
      if (current.status === "paired") return current;
      const now = Date.now();
      if (current.status !== "pending" || (!current.persistingPair && current.expiresAt <= now)) return null;
      if (!current.persistingPair && (current.pairRetryAt ?? 0) > now) return current;

      receiver.confirmed = true;
      if (current.web.confirmed && current.mobile?.confirmed && !current.persistingPair) {
        current.persistingPair = true;
        current.pairRetryCount ??= 0;
        current.pairRetryAt = now;
        await transaction.setAlarm(current.pairRetryAt + PAIR_PERSIST_RETRY_MS);
      }
      await transaction.put(this.sessionKey, current);
      return current;
    });
    if (!session) return json({ error: "expired" }, 410);
    if (!session.persistingPair) {
      if (session.status === "pending" && session.pairRetryAt !== undefined) {
        return json({ error: "pair_limit_or_unavailable" }, 409);
      }
      return json({ status: session.status, phrase: session.phrase, attemptId: session.web.id, peerConfirmed: session.web.confirmed && session.mobile?.confirmed });
    }
    try {
      const complete = await this.finishPairing(session, true);
      const paired = complete ?? await this.getSession();
      if (!paired || paired.web.id !== session.web.id || (!complete && paired.status !== "paired")) {
        return json({ error: "pairing_retry_pending" }, 503);
      }
      if (paired.status !== "paired") return json({ error: "pair_limit_or_unavailable" }, 409);
      return json({ status: paired.status, phrase: paired.phrase, attemptId: paired.web.id, peerConfirmed: true });
    } catch {
      return json({ error: "pairing_retry_pending" }, 503);
    }
  }

  private finishPairing(session: PairSession, explicit = false): Promise<PairSession | null> {
    this.pairingWrite ??= this.commitPairing(session, explicit).finally(() => { this.pairingWrite = null; });
    return this.pairingWrite;
  }

  private async commitPairing(session: PairSession, explicit: boolean): Promise<PairSession | null> {
    const attempt = await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get<PairSession>(this.sessionKey);
      if (current?.web.id !== session.web.id || current.mobile?.id !== session.mobile?.id
        || current.status !== "pending" || !current.persistingPair) return null;

      const retries = current.pairRetryCount ?? 0;
      if (retries >= MAX_PAIR_PERSIST_ATTEMPTS && !explicit) {
        await transaction.deleteAlarm();
        return null;
      }
      const now = Date.now();
      const retryAt = current.pairRetryAt ?? 0;
      if (retryAt > now) {
        if (retries < MAX_PAIR_PERSIST_ATTEMPTS) await transaction.setAlarm(retryAt);
        return null;
      }
      current.pairRetryCount = Math.min(retries + 1, MAX_PAIR_PERSIST_ATTEMPTS);
      current.pairRetryAt = now + Math.min(60_000, PAIR_PERSIST_RETRY_MS * 2 ** retries);
      if (current.pairRetryCount < MAX_PAIR_PERSIST_ATTEMPTS) await transaction.setAlarm(current.pairRetryAt);
      else await transaction.deleteAlarm();
      await transaction.put(this.sessionKey, current);
      return current;
    });
    if (!attempt) return null;
    const persisted = await this.persistPair(attempt).catch((error: unknown) => {
      if (!pairStorageAtCapacity(error)) throw error;
      return false;
    });
    const finalized = await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get<PairSession>(this.sessionKey);
      if (current?.web.id !== session.web.id || current.mobile?.id !== session.mobile?.id) return { session: null, notify: false };
      if (current.status !== "pending" || !current.persistingPair) return { session: current, notify: false };
      delete current.persistingPair;
      const now = Date.now();
      current.status = persisted ? "paired" : current.expiresAt <= now ? "expired" : "pending";
      if (current.status === "pending") {
        current.pairRetryAt = Math.max(current.pairRetryAt ?? 0, now + PAIR_PERSIST_RETRY_MS);
        await transaction.setAlarm(current.expiresAt);
      } else {
        delete current.pairRetryCount;
        delete current.pairRetryAt;
        await transaction.deleteAlarm();
      }
      await transaction.put(this.sessionKey, current);
      return { session: current, notify: persisted };
    });
    if (finalized.notify && finalized.session) {
      const { phrase, web, mobile } = finalized.session;
      this.broadcast({ type: "paired", phrase, webLabel: web.label, mobileLabel: mobile?.label });
    }
    return finalized.session;
  }

  private async status(request: Request) {
    const session = await this.getSession();
    if (!session) return json({ error: "not_found" }, 404);
    const role = request.headers.get("x-qr-role") as ReceiverRole | null;
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const receiver = role === "web" ? session.web : role === "mobile" ? session.mobile : undefined;
    if (!receiver || receiver.tokenHash !== await hashToken(token)) return json({ error: "unauthorized" }, 401);
    if (role === "mobile") {
      const blocked = await rejectMobileRelease(this.env);
      if (blocked) return blocked;
    }
    const attemptId = request.headers.get("x-qr-pair-attempt");
    if (attemptId !== null && attemptId !== session.web.id) return json({ error: "pair_attempt_changed" }, 409);
    if (session.revokeRequestedAt !== undefined && !session.revokePersisted) {
      return json({ error: "pairing_retry_pending" }, 503);
    }
    if (session.status === "revoked") {
      return revokedPairStatus(session.code, session.web.id, receiver.id);
    }
    if (role === "web" && this.historicalRetentionDeadline(session, Date.now()) !== null) {
      // A read-only status response remains available if historical repair fails.
      await this.rearmHistoricalRetention(session.web).catch(() => {});
    }
    const status = session.status === "pending" && !session.persistingPair && session.expiresAt <= Date.now()
      ? "expired" : session.status;
    const mobileLabel = session.mobile ? (await this.env.DB.prepare("SELECT label FROM receivers WHERE id = ? AND kind = 'mobile' AND revoked_at IS NULL").bind(session.mobile.id).first<{ label: string }>())?.label ?? session.mobile.label : null;
    return json({ status, code: session.code, phrase: session.phrase, expiresAt: session.expiresAt, receiverId: receiver.id, attemptId: session.web.id, selfConfirmed: receiver.confirmed, peerLabel: role === "web" ? mobileLabel : session.web.label, peerConfirmed: role === "web" ? session.mobile?.confirmed ?? false : session.web.confirmed });
  }

  private async createHandoff(body: Record<string, unknown>) {
    const data = validatePayload(body['data']);
    if (!data) return json({ error: "invalid_payload" }, 400);
    const policy = await mobileReleaseDecision(this.env);
    if (policy.status !== "allowed") return mobileReleaseDenial(policy);
    const now = Date.now();
    const id = typeof body['requestId'] === 'string'
      ? await hashToken(JSON.stringify([body['senderId'],body['webId'],body['requestId']]))
      : crypto.randomUUID();
    const event = { id, data, createdAt: now, expiresAt: now + HANDOFF_TTL_MS };
    const saved = await this.ctx.storage.transaction(async (transaction) => {
      const session = await transaction.get<PairSession>(this.sessionKey);
      if (!session || session.status !== "paired" || !session.mobile) return { error: "not_paired", status: 409 } as const;
      if (body['senderId'] !== session.mobile.id) return { error: "unauthorized", status: 401 } as const;
      if (body['webId'] !== undefined && (session.web.id !== body['webId'] || session.revokeRequestedAt !== undefined
        || !this.hasConfirmedHistoricalLink(session))) return {error:'pair_attempt_changed',status:409} as const;
      const current = (await transaction.get<HandoffEvent[]>(this.eventsKey)) ?? [];
      const active = current.filter((item) => item.expiresAt > now);
      const duplicate = active.find(item => item.id === id);
      if (duplicate) {
        if (duplicate.data !== data) return {error:'idempotency_conflict',status:409} as const;
        return {duplicate};
      }
      if (active.length >= MAX_RETAINED_HANDOFFS || active.filter((item) => !item.acknowledgedAt).length >= MAX_PENDING_HANDOFFS) {
        return { error: "queue_full", status: 429 } as const;
      }
      active.push(event);
      if (new TextEncoder().encode(JSON.stringify(active)).byteLength > MAX_HANDOFF_QUEUE_BYTES) {
        return { error: "queue_full", status: 429 } as const;
      }
      await transaction.put(this.eventsKey, active);
      const deadline = this.nextAlarm(session, active);
      if (deadline !== null) await transaction.setAlarm(deadline);
      return { session };
    });
    if ("error" in saved) return json({ error: saved.error }, saved.status);
    if (saved.duplicate) return json({event:publicEvent(saved.duplicate)},200);
    const { session } = saved;
    const accepted = () => json({ event: publicEvent(event) }, 201);
    if (policy.revision !== null && !await this.canDeliverHandoff(policy.revision)) return accepted();

    const webMessage = { type: "handoff", event: publicEvent(event) };
    if (this.broadcast(webMessage, "web")) return accepted();

    const connectorSockets = await this.getActiveConnectorSockets(session.web.id).catch(() => []);
    if (policy.revision !== null && !await this.canDeliverHandoff(policy.revision)) return accepted();
    if (this.broadcast(webMessage, "web")) return accepted();

    const connectorMessage = JSON.stringify({ type: "handoff", eventId: event.id });
    let sentToConnector = false;
    for (const socket of connectorSockets) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(connectorMessage);
        sentToConnector = true;
      } catch {
        socket.close(1001, "socket unavailable");
      }
    }
    if (!sentToConnector) {
      this.ctx.waitUntil(this.dispatchHandoffPush(session.web.id, session.code, event, policy.revision));
    }
    return accepted();
  }

  private async acknowledgeHandoff(request: Request, body: Record<string, unknown>) {
    const session = await this.getSession();
    if (!session || session.status !== "paired") return json({ error: "not_paired" }, 409);
    const eventId = typeof body['eventId'] === "string" ? body['eventId'] : "";
    if (!eventId) return json({ error: "invalid_request" }, 400);
    const connectorId = request.headers.get("x-qr-connector-id") ?? "";
    if (connectorId) {
      if (approvedConnectorExtension(this.env) === "") return json({ error: "connector_unavailable" }, 403);
      const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const connector = await this.env.DB.prepare("SELECT id, token_hash FROM receiver_connectors WHERE id = ? AND receiver_id = ? AND extension_id = COALESCE(?, extension_id) AND revoked_at IS NULL").bind(connectorId, session.web.id, approvedConnectorExtension(this.env)).first<{ id: string; token_hash: string }>();
      if (!connector || connector.token_hash !== await hashToken(token)) return json({ error: "unauthorized" }, 401);
    } else {
      const token = request.headers.get("x-qr-web-token") ?? "";
      if (session.web.tokenHash !== await hashToken(token)) return json({ error: "unauthorized" }, 401);
    }
    const acknowledgedAt = await this.ctx.storage.transaction(async (transaction) => {
      const currentSession = await transaction.get<PairSession>(this.sessionKey);
      if (currentSession?.status !== "paired" || currentSession.web.id !== session.web.id) return null;
      const events = (await transaction.get<HandoffEvent[]>(this.eventsKey)) ?? [];
      const now = Date.now();
      const event = events.find((item) => item.id === eventId && item.expiresAt > now);
      if (!event) return null;
      if (!event.acknowledgedAt) {
        event.acknowledgedAt = now;
        await transaction.put(this.eventsKey, events);
      }
      return event.acknowledgedAt;
    });
    return acknowledgedAt === null ? json({ status: "expired", eventId })
      : json({ status: "acknowledged", eventId, acknowledgedAt });
  }

  private async handoffStatus(body: Record<string, unknown>) {
    const session = await this.getSession();
    if (!session || session.status !== "paired" || !session.mobile) return json({ error: "not_paired" }, 409);
    if (body['senderId'] !== session.mobile.id) return json({ error: "unauthorized" }, 401);
    const eventId = typeof body['eventId'] === "string" ? body['eventId'] : "";
    if (!eventId) return json({ error: "invalid_request" }, 400);
    const event = (await this.getEvents()).find((item) => item.id === eventId);
    if (!event || event.expiresAt <= Date.now()) return json({ status: "expired", eventId });
    return json({ status: event.acknowledgedAt ? "acknowledged" : "pending", eventId, acknowledgedAt: event.acknowledgedAt ?? null });
  }

  private async revoke(body: Record<string, unknown>, expected?: { webId: string; mobileId: string }) {
    const session = await this.getSession();
    if (!session) return json({ error: "not_found" }, 404);
    if (expected && (session.web.id !== expected.webId || session.mobile?.id !== expected.mobileId)) {
      return json({ error: "pair_attempt_changed" }, 409);
    }
    const receiver = await this.authorizeSessionReceiver(session, body);
    if (!receiver) return json({ error: "unauthorized" }, 401);
    if (body['role'] === "mobile") {
      const blocked = await rejectMobileRelease(this.env);
      if (blocked) return blocked;
    }
    if (!expected && attemptDoesNotMatch(this.env, body['attemptId'], session.web.id)) {
      return json({ error: "pair_attempt_changed" }, 409);
    }
    const revoking = await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get<PairSession>(this.sessionKey);
      if (current?.web.id !== session.web.id || current.mobile?.id !== session.mobile?.id
        || (current.status !== "paired" && current.status !== "revoked")) return null;
      if (current.revokePersisted) return current;

      const now = Date.now();
      current.status = "revoked";
      current.revokeRequestedAt ??= now;
      current.revokeRequestedBy ??= receiver.id === current.web.id ? "web" : "mobile";
      await transaction.put(this.sessionKey, current);
      await transaction.delete(this.eventsKey);
      const deadline = now + PAIR_REVOKE_RETRY_MS;
      const scheduled = await transaction.getAlarm();
      if (scheduled === null || scheduled > deadline) await transaction.setAlarm(deadline);
      return current;
    });
    if (!revoking) return json({ error: "not_paired" }, 409);
    try {
      if (revoking.revokePersisted || await this.finishRevocation(revoking)) {
        const response = json({ status: "revoked" });
        response.headers.set(REVOKE_PERSISTED_HEADER, "1");
        return response;
      }
    } catch {
      // The persisted intention and alarm survive an unconfirmed D1 result.
    }
    return json({ error: "pairing_retry_pending" }, 503);
  }

  private finishRevocation(session: PairSession): Promise<boolean> {
    this.revocationWrite ??= this.commitRevocation(session).finally(() => { this.revocationWrite = null; });
    return this.revocationWrite;
  }

  private async commitRevocation(session: PairSession): Promise<boolean> {
    if (!session.mobile || session.revokeRequestedAt === undefined) return false;
    const persisted = await revokePersistedPair(this.env, session.code, {
      webId: session.web.id, mobileId: session.mobile.id, requestedAt: session.revokeRequestedAt
    });
    if (!persisted) return false;
    const notification = await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get<PairSession>(this.sessionKey);
      if (current?.status !== "revoked" || current.web.id !== session.web.id || current.mobile?.id !== session.mobile?.id
        || current.revokeRequestedAt !== session.revokeRequestedAt) return null;
      const by = current.revokeRequestedBy === "mobile" ? current.mobile?.label ?? current.web.label : current.web.label;
      delete current.revokeRequestedAt;
      delete current.revokeRequestedBy;
      delete current.revokeRetryDelayMs;
      current.revokePersisted = true;
      await transaction.put(this.sessionKey, current);
      await transaction.deleteAlarm();
      return { type: "revoked", by };
    });
    if (!notification) return false;
    this.broadcast(notification);
    for (const socket of this.ctx.getWebSockets()) socket.close(1000, "pair revoked");
    return true;
  }

  private async disconnectConnectors() {
    this.broadcast({ type: "connector_disconnected" }, "connector");
    for (const socket of this.ctx.getWebSockets("connector")) socket.close(1000, "connector disconnected");
    return json({ status: "disconnected" });
  }

  private async events(request: Request) {
    const session = await this.getSession();
    const connectorId = request.headers.get("x-qr-connector-id") ?? "";
    if (connectorId) {
      if (approvedConnectorExtension(this.env) === "") return json({ error: "connector_unavailable" }, 403);
      const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const connector = session ? await this.env.DB.prepare("SELECT id, token_hash FROM receiver_connectors WHERE id = ? AND receiver_id = ? AND extension_id = COALESCE(?, extension_id) AND revoked_at IS NULL").bind(connectorId, session.web.id, approvedConnectorExtension(this.env)).first<{ id: string; token_hash: string }>() : null;
      if (!session || session.status !== "paired" || !connector || connector.token_hash !== await hashToken(token)) return json({ error: "unauthorized" }, 401);
      const requestedEventId = new URL(request.url).searchParams.get("event");
      const events = (await this.getEvents()).filter((event) => event.expiresAt > Date.now());
      return json({ events: (requestedEventId ? events.filter((event) => event.id === requestedEventId) : events).map(publicEvent) });
    }
    const requestUrl = new URL(request.url);
    const receiverId = requestUrl.searchParams.get("receiver");
    if (!session || session.status !== "paired" || (receiverId && receiverId !== session.web.id)) return json({ error: "unauthorized" }, 401);
    const events = (await this.getEvents()).filter((event) => event.expiresAt > Date.now());
    const requestedEventId = requestUrl.searchParams.get("event");
    return json({ events: (requestedEventId ? events.filter((event) => event.id === requestedEventId) : events).map(publicEvent) });
  }

  private async socket(request: Request) {
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "upgrade_required" }, 426);
    const session = await this.getSession();
    if (new URL(request.url).pathname === "/connector-ws") return this.connectorSocket(request, session);
    const token = request.headers.get("x-qr-web-token") ?? "";
    const sourceKey = request.headers.get("x-qr-web-socket-source") ?? "";
    if (!session || session.status !== "paired" || !token || !sourceKey) return json({ error: "unauthorized" }, 401);
    const digest = await hashToken(token);
    if (session.web.tokenHash !== digest) return json({ error: "unauthorized" }, 401);
    if (this.webSocketCount() >= webSocketRoomLimit) return webSocketUnavailable();

    const owner = { id: crypto.randomUUID(), code: session.code, receiverId: session.web.id };
    this.pendingWebSockets.add(owner.id);
    let acceptedSocket: WebSocket | undefined;
    let reserved = false;
    try {
      reserved = await reserveWebSocket(this.env.DB, owner, digest, sourceKey, Date.now());
      if (!reserved) return webSocketUnavailable();
      const current = await this.getSession();
      if (!this.pendingWebSockets.has(owner.id) || !current || current.status !== "paired"
          || current.web.id !== owner.receiverId || current.web.tokenHash !== digest
          || this.webSocketCount() > webSocketRoomLimit) return webSocketUnavailable();

      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server, ["web", owner.id]);
      acceptedSocket = server;
      server.serializeAttachment({ role: "web", leaseId: owner.id, code: owner.code } satisfies WebAttachment);
      server.send(JSON.stringify({ type: "state", status: current.status, phrase: current.phrase, expiresAt: current.expiresAt, mobileLabel: current.mobile?.label ?? null, webConfirmed: current.web.confirmed, mobileConfirmed: current.mobile?.confirmed ?? false }));
      return new Response(null, { status: 101, webSocket: client });
    } catch {
      if (acceptedSocket?.readyState === WebSocket.OPEN) acceptedSocket.close(1011, "connection unavailable");
      return webSocketUnavailable();
    } finally {
      this.pendingWebSockets.delete(owner.id);
      if (reserved && !acceptedSocket) this.ctx.waitUntil(releaseWebSocket(this.env.DB, owner.id, owner.code));
    }
  }

  private webSocketCount(): number {
    return this.pendingWebSockets.size + this.ctx.getWebSockets("web")
      .filter(socket => socket.readyState !== WebSocket.CLOSED).length;
  }

  private closeLegacyWebSockets(): void {
    if (this.checkedLegacyWebSockets) return;
    this.checkedLegacyWebSockets = true;
    for (const socket of this.ctx.getWebSockets("web")) {
      const attachment = socket.deserializeAttachment() as WebAttachment | null;
      if (!attachment?.leaseId && socket.readyState === WebSocket.OPEN) socket.close(1001, "connection updated");
    }
  }

  private async retireWebSocket(id: string, code: string): Promise<Response> {
    this.pendingWebSockets.delete(id);
    const sockets = this.ctx.getWebSockets(id).filter(socket => socket.readyState !== WebSocket.CLOSED);
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) socket.close(1001, "connection finished");
    }
    if (sockets.length === 0) await releaseWebSocket(this.env.DB, id, code);
    return new Response(null, { status: 204 });
  }

  override async webSocketClose(socket: WebSocket) {
    const attachment = socket.deserializeAttachment() as WebAttachment | null;
    if (attachment?.role !== "web" || !attachment.leaseId || !attachment.code) return;
    if (socket.readyState === WebSocket.CLOSED) {
      await releaseWebSocket(this.env.DB, attachment.leaseId, attachment.code);
    } else {
      await scheduleWebSocketRetirement(this.env.DB, attachment.leaseId, attachment.code, Date.now());
    }
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    this.closeLegacyWebSockets();
    if (typeof message !== "string") return socket.close(1003, "text only");
    const attachment = socket.deserializeAttachment() as ConnectorAttachment | WebAttachment | null;
    if (attachment?.role === "web" && !attachment.leaseId) return socket.close(1001, "connection updated");
    if (attachment?.role !== "connector" || socket.readyState !== WebSocket.OPEN) return;
    const approvedExtension = approvedConnectorExtension(this.env);
    if (approvedExtension === "") return socket.close(1008, "connector unavailable");
    if (message !== "ping") return socket.close(1008, "unsupported connector message");
    const now = Date.now();
    const { receiverId, extensionId } = attachment;
    if (approvedExtension && extensionId && approvedExtension !== extensionId) return socket.close(1008, "connector unavailable");
    const refreshActivity = attachment.activityAt === undefined || now - attachment.activityAt >= CONNECTOR_ACTIVITY_INTERVAL_MS;
    const checkHeartbeat = receiverId && extensionId && (attachment.heartbeatAttemptAt === undefined
      || now - attachment.heartbeatAttemptAt >= CONNECTOR_HEARTBEAT_CHECK_INTERVAL_MS);
    if (refreshActivity || checkHeartbeat) {
      // Transport activity does not depend on receiving a room D1 sampling slot.
      socket.serializeAttachment({
        ...attachment,
        activityAt: refreshActivity ? now : attachment.activityAt,
        heartbeatAttemptAt: checkHeartbeat ? now : attachment.heartbeatAttemptAt,
      });
    }
    if (!checkHeartbeat || !receiverId || !extensionId) return;
    const pairCode = await this.ctx.storage.transaction(async (transaction) => {
      const session = await transaction.get<PairSession>(this.sessionKey);
      if (session?.status !== "paired" || session.web.id !== receiverId) return null;
      const recent = (session.connectorHeartbeatWrites ?? []).filter((entry) => entry.at > now - CONNECTOR_HEARTBEAT_WINDOW_MS);
      if (recent.length >= MAX_CONNECTOR_HEARTBEAT_WRITES_PER_ROOM || recent.some((entry) => entry.extensionId === extensionId)) return null;
      session.connectorHeartbeatWrites = [...recent, { extensionId, at: now }];
      await transaction.put(this.sessionKey, session);
      return session.code;
    });
    if (!pairCode) return;
    const touched = await this.env.DB.prepare(`UPDATE receiver_connectors SET last_seen_at = MAX(last_seen_at, ?1)
        WHERE id = ?2 AND receiver_id = ?3 AND extension_id = ?4
          AND revoked_at IS NULL
          AND EXISTS (SELECT 1 FROM pairings p JOIN receivers r ON r.id = p.web_receiver_id
            WHERE p.id = ?5 AND r.id = ?3 AND r.kind = 'web' AND p.revoked_at IS NULL AND r.revoked_at IS NULL)
        RETURNING id`)
      .bind(now, attachment.connectorId, receiverId, extensionId, pairCode).first<string>("id");
    if (socket.readyState !== WebSocket.OPEN) return;
    if (!touched) return socket.close(1008, "connector unavailable");
  }

  private async connectorSocket(request: Request, session: PairSession | null) {
    const approvedExtension = approvedConnectorExtension(this.env);
    if (approvedExtension === "") return json({ error: "connector_unavailable" }, 403);
    const connectorId = request.headers.get("x-qr-connector-id") ?? "";
    const token = request.headers.get("x-qr-connector-token") ?? "";
    if (!session || session.status !== "paired" || !connectorId || !token) return json({ error: "unauthorized" }, 401);
    const connector = await this.env.DB.prepare("SELECT id, receiver_id, token_hash, extension_id, label FROM receiver_connectors WHERE id = ? AND receiver_id = ? AND extension_id = COALESCE(?, extension_id) AND revoked_at IS NULL").bind(connectorId, session.web.id, approvedExtension).first<ConnectorRecord>();
    if (!connector || connector.token_hash !== await hashToken(token)) return json({ error: "unauthorized" }, 401);
    const possibleConflicts = this.liveConnectorSockets(Date.now()).filter((socket) => {
      const attachment = socket.deserializeAttachment() as ConnectorAttachment | null;
      return attachment?.connectorId !== connectorId && (approvedExtension !== null
        || attachment?.receiverId !== session.web.id
        || attachment.extensionId === undefined
        || attachment.extensionId === connector.extension_id);
    });
    let reconciliationFailed = false;
    if (possibleConflicts.length) {
      // Re-link can retire a connector while its socket is still open. Do not
      // re-read the entire legacy membership list on an unrelated connection.
      try {
        await this.getActiveConnectorSockets(session.web.id, possibleConflicts);
      } catch {
        reconciliationFailed = true;
      }
    }
    const current = await this.getSession();
    if (current?.status !== "paired" || current.web.id !== session.web.id) return json({ error: "unauthorized" }, 401);
    const now = Date.now();
    const liveSockets = this.liveConnectorSockets(now);
    const existing = liveSockets.filter((socket) => {
      const attachment = socket.deserializeAttachment() as ConnectorAttachment | null;
      // An inherited attachment without a verified binding might belong to
      // this extension. Count it until membership can classify it.
      return attachment?.connectorId === connectorId
        || attachment?.receiverId !== current.web.id
        || attachment.extensionId === undefined
        || attachment.extensionId === connector.extension_id;
    });
    const strictRoomFull = approvedExtension !== null && liveSockets.length >= MAX_STRICT_CONNECTOR_SOCKETS_PER_ROOM;
    if (existing.length >= MAX_OPEN_SOCKETS_PER_CONNECTOR || strictRoomFull) {
      if (reconciliationFailed) return json({ error: "connector_temporarily_unavailable" }, 503);
      return json({ error: "connector_already_connected" }, 409);
    }
    const pair = new WebSocketPair();
    const { 0: client, 1: server } = pair;
    this.ctx.acceptWebSocket(server, ["connector"]);
    server.serializeAttachment({ role: "connector", connectorId, receiverId: current.web.id, extensionId: connector.extension_id, activityAt: now } satisfies ConnectorAttachment);
    server.send(JSON.stringify({ type: "state", status: session.status }));
    const protocol = request.headers.get("sec-websocket-protocol")?.split(",").map((value) => value.trim()).find((value) => value.startsWith(CONNECTOR_PROTOCOL_PREFIX));
    return new Response(null, { status: 101, ...(protocol ? { headers: { "sec-websocket-protocol": protocol } } : {}), webSocket: client });
  }

  private liveConnectorSockets(now: number) {
    return this.ctx.getWebSockets("connector").filter((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      const attachment = socket.deserializeAttachment() as ConnectorAttachment | null;
      if (attachment?.role !== "connector") return false;
      if (attachment.activityAt === undefined) {
        socket.serializeAttachment({ ...attachment, activityAt: now });
        return true;
      }
      if (now - attachment.activityAt < CONNECTOR_IDLE_TIMEOUT_MS) return true;
      socket.close(1001, "connector idle");
      return false;
    });
  }

  private async getActiveConnectorSockets(receiverId: string, candidates?: WebSocket[]) {
    const approvedExtension = approvedConnectorExtension(this.env);
    if (approvedExtension === "") return [];
    const sockets = candidates ?? this.liveConnectorSockets(Date.now());
    if (!sockets.length) return [];
    const select = "SELECT id, extension_id FROM receiver_connectors WHERE receiver_id = ? AND extension_id = COALESCE(?, extension_id) AND revoked_at IS NULL";
    const query = candidates
      ? this.env.DB.prepare(`${select} AND id IN (SELECT value FROM json_each(?))`).bind(
        receiverId, approvedExtension, JSON.stringify(candidates.map((socket) => (socket.deserializeAttachment() as ConnectorAttachment).connectorId))
      )
      : this.env.DB.prepare(select).bind(receiverId, approvedExtension);
    const connectors = await query.all<{ id: string; extension_id: string }>();
    const active = new Map(connectors.results.map((connector) => [connector.id, connector.extension_id]));
    return sockets.filter((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      const attachment = socket.deserializeAttachment() as ConnectorAttachment | null;
      const extensionId = attachment?.role === "connector" ? active.get(attachment.connectorId) : undefined;
      if (attachment && extensionId) {
        if (attachment.receiverId !== receiverId || attachment.extensionId !== extensionId) {
          socket.serializeAttachment({ ...attachment, receiverId, extensionId });
        }
        return true;
      }
      socket.close(1008, "connector unavailable");
      return false;
    });
  }

  private async canDeliverHandoff(revision: number | null): Promise<boolean> {
    if (revision === null) return this.env.MOBILE_RELEASE_CONTROL_ENABLED !== "true";
    const active = await mobileReleaseDecision(this.env);
    return active.status === "allowed" && active.revision === revision;
  }

  private async dispatchHandoffPush(receiverId: string, code: string, event: HandoffEvent, revision: number | null) {
    if (!await this.canDeliverHandoff(revision)) return;
    const deadline = Date.now() + PUSH_DELIVERY_MS;
    const channels = await this.env.DB.prepare("SELECT ch.id, ch.endpoint, ch.p256dh, ch.auth, ch.kind, ch.updated_at FROM receiver_delivery_channels ch LEFT JOIN receiver_connectors c ON ch.connector_id = c.id WHERE ch.receiver_id = ? AND ch.revoked_at IS NULL AND (ch.kind = 'web_push' OR (c.extension_id <> '' AND c.extension_id = COALESCE(?, c.extension_id) AND c.revoked_at IS NULL)) ORDER BY CASE ch.kind WHEN 'extension_push' THEN 0 ELSE 1 END, ch.updated_at DESC, ch.id LIMIT ?").bind(receiverId, approvedConnectorExtension(this.env), MAX_WEB_PUSH_CHANNELS + 1).all<DeliveryChannel>();
    await deliverHandoffPush(
      channels.results,
      async (channel, deadline) => {
        if (!await this.canDeliverHandoff(revision)) return { sent: false };
        return sendHandoffPush(channel, { publicKey: this.env.VAPID_PUBLIC_KEY, privateKey: this.env.VAPID_PRIVATE_KEY, subject: this.env.VAPID_SUBJECT }, event.id, code, event.expiresAt, deadline);
      },
      async (channel) => { await this.env.DB.prepare("UPDATE receiver_delivery_channels SET revoked_at = ? WHERE id = ? AND receiver_id = ? AND updated_at = ? AND revoked_at IS NULL").bind(Date.now(), channel.id, receiverId, channel.updated_at).run(); },
      deadline
    );
  }

  private broadcast(message: Record<string, unknown>, tag?: string) {
    const encoded = JSON.stringify(message);
    const connectorDisabled = approvedConnectorExtension(this.env) === "";
    let sent = false;
    for (const socket of this.ctx.getWebSockets(tag)) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (connectorDisabled && (socket.deserializeAttachment() as ConnectorAttachment | null)?.role === "connector") {
        socket.close(1008, "connector unavailable");
        continue;
      }
      try {
        socket.send(encoded);
        sent = true;
      } catch {
        socket.close(1001, "socket unavailable");
      }
    }
    return sent;
  }

  private async requirePendingSession() {
    const session = await this.getSession();
    if (!session) return json({ error: "not_found" }, 404);
    if (session.status !== "pending" || session.expiresAt <= Date.now()) return json({ error: "expired" }, 410);
    return session;
  }

  private async authorizeSessionReceiver(session: PairSession, body: Record<string, unknown>) {
    const role = body['role'];
    const token = typeof body['token'] === "string" ? body['token'] : "";
    const receiver = role === "web" ? session.web : role === "mobile" ? session.mobile : undefined;
    return receiver && receiver.tokenHash === await hashToken(token) ? receiver : null;
  }

  private async persistPair(session: PairSession): Promise<boolean> {
    const mobile = session.mobile;
    if (!mobile) return false;
    const now = Date.now();
    const legacyCommitOpen = "NOT EXISTS (SELECT 1 FROM mobile_enrollment_retention WHERE singleton = 1 AND legacy_drained_at > 0)";
    const quotaAvailable = `NOT EXISTS(
      SELECT 1 FROM pairings p JOIN receivers r ON r.id = p.web_receiver_id
      WHERE p.mobile_receiver_id = ? AND p.revoked_at IS NULL AND r.revoked_at IS NULL
      LIMIT 1 OFFSET ?
    )`;
    // Admit both new receiver rows together. The final lookup also recognizes
    // an exact retry after a previous batch committed.
    const results = await this.env.DB.batch([
      this.env.DB.prepare(`WITH proposed (code, web_id, web_hash, web_label, mobile_id, mobile_hash, mobile_label, created_at) AS (
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ), eligible AS (
        SELECT * FROM proposed
        WHERE web_id <> mobile_id
          AND NOT EXISTS (SELECT 1 FROM pairings WHERE id = proposed.code)
          AND NOT EXISTS (SELECT 1 FROM receivers r WHERE r.id = proposed.web_id
            AND (r.token_hash <> proposed.web_hash OR r.kind <> 'web' OR r.revoked_at IS NOT NULL))
          AND NOT EXISTS (SELECT 1 FROM receivers r WHERE r.id = proposed.mobile_id
            AND (r.token_hash <> proposed.mobile_hash OR r.kind <> 'mobile' OR r.revoked_at IS NOT NULL))
          AND ${legacyCommitOpen}
          AND ${quotaAvailable}
      )
      INSERT INTO receivers (id, token_hash, kind, label, created_at)
      SELECT web_id, web_hash, 'web', web_label, created_at FROM eligible
        WHERE NOT EXISTS (SELECT 1 FROM receivers r WHERE r.id = eligible.web_id)
      UNION ALL
      SELECT mobile_id, mobile_hash, 'mobile', mobile_label, created_at FROM eligible
        WHERE NOT EXISTS (SELECT 1 FROM receivers r WHERE r.id = eligible.mobile_id)`)
        .bind(session.code, session.web.id, session.web.tokenHash, session.web.label,
          mobile.id, mobile.tokenHash, mobile.label, now, mobile.id, MAX_ACTIVE_PAIRINGS - 1),
      this.env.DB.prepare(`INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at)
        SELECT ?, w.id, m.id, ? FROM receivers w, receivers m
        WHERE w.id = ? AND w.token_hash = ? AND w.kind = 'web' AND w.revoked_at IS NULL
          AND m.id = ? AND m.token_hash = ? AND m.kind = 'mobile' AND m.revoked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM pairings WHERE id = ?)
          AND ${legacyCommitOpen}
          AND ${quotaAvailable}`)
        .bind(session.code, now, session.web.id, session.web.tokenHash, mobile.id, mobile.tokenHash,
          session.code, mobile.id, MAX_ACTIVE_PAIRINGS - 1),
      this.env.DB.prepare(`SELECT p.id FROM pairings p
        JOIN receivers w ON w.id = p.web_receiver_id JOIN receivers m ON m.id = p.mobile_receiver_id
        WHERE p.id = ? AND w.id = ? AND w.token_hash = ? AND m.id = ? AND m.token_hash = ?
          AND p.revoked_at IS NULL AND w.revoked_at IS NULL AND m.revoked_at IS NULL`)
        .bind(session.code, session.web.id, session.web.tokenHash, mobile.id, mobile.tokenHash)
    ]);
    return results[2]?.results.length === 1;
  }

  private async getSession() { return (await this.ctx.storage.get<PairSession>(this.sessionKey)) ?? null; }
  private async getEvents() { return (await this.ctx.storage.get<HandoffEvent[]>(this.eventsKey)) ?? []; }
  private nextAlarm(session: PairSession | null, events: HandoffEvent[]): number | null {
    const sessionDeadline = session?.status === "expired" && !session.mobile && !session.persistingPair
      ? session.expiresAt + EXPIRED_PAIR_RETENTION_MS
      : session?.status === "pending" ? session.expiresAt : undefined;
    const deadlines = [sessionDeadline, ...events.map((event) => event.expiresAt)]
      .filter((value): value is number => typeof value === "number");
    return deadlines.length ? Math.min(...deadlines) : null;
  }

}

async function retireWebSockets(env: Env, now: number): Promise<void> {
  const retirements = await claimWebSocketRetirements(env.DB, now);
  const retired = await Promise.allSettled(retirements.map(async (owner) => {
    const response = await pairStub(env, owner.code).fetch("https://pair.internal/retire-web-socket", jsonRequest(owner));
    if (!response.ok) throw new Error("web_socket_retirement_unavailable");
  }));
  if (retired.some(result => result.status === "rejected")) throw new Error("web_socket_retirement_incomplete");
}

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const socketRetirements = retireWebSockets(env, controller.scheduledTime);
    const housekeepAdmission = env.PAIR_ADMISSION_PROTOTYPE === "true"
      ? [clearRetiredAdmissionSlots(env.DB, controller.scheduledTime), reconcileReservedRooms(env, controller.scheduledTime)]
      : [];
    if (pairCollectionEnabled(env)) housekeepAdmission.push(collectClosedPairs(env, controller.scheduledTime));
    if (env.PAIR_ADMISSION_PROTOTYPE === "true" && env.PAIR_REQUIRE_ATTEMPT_ID === "true") {
      housekeepAdmission.push(expireRetiredPairReceipts(env.DB, controller.scheduledTime));
      if (env.PAIR_MOBILE_EXPIRY_ENABLED === "true") {
        housekeepAdmission.push(expireIdleMobileEnrollments(env.DB, controller.scheduledTime));
      }
    }
    const legacyDrain = env.WEB_SOCKET_LEGACY_DRAIN === "true"
      ? drainLegacyWebSockets(env.DB, async (code) => {
        const response = await pairStub(env, code).fetch("https://pair.internal/check-legacy-web-sockets", jsonRequest({}));
        if (response.status === 409) return false;
        if (response.status !== 204) throw new Error("legacy_web_socket_check_unavailable");
        return true;
      })
      : Promise.resolve();
    const results = await Promise.allSettled([socketRetirements, legacyDrain, ...housekeepAdmission]);
    if (results.slice(2).some(result => result.status === "rejected")) {
      throw new Error("pair_admission_housekeeping_incomplete");
    }
    if (results[0].status === "rejected") throw results[0].reason;
    if (results[1].status === "rejected") throw results[1].reason;
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === MOBILE_RELEASE_ADMIN_PATH) {
      return handleMobileReleaseAdmin(request, env, json, boundedHandoffRequest);
    }
    if (url.pathname === PAIR_INVITATION_ADMIN_PATH) {
      return handlePairInvitationAdmin(request, env, json, boundedHandoffRequest);
    }
    if (url.pathname === HISTORICAL_PAIR_RETENTION_PATH) {
      return handleHistoricalPairRetention(request, env, json, boundedHandoffRequest, (id, mode) =>
        env.PAIR_DO.get(env.PAIR_DO.idFromString(id)).inspectHistoricalRetention(mode));
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders(request) });
    if (request.method === "GET" && url.pathname === "/api/v1/mobile/release-policy") {
      return withCors(json(await mobileReleaseDecision(env)), request);
    }

    const createRequest = request.method === "POST" && url.pathname === "/api/v1/pairs";
    let admissionEpoch: number | undefined;
    let invitationRequired = false;
    const match = url.pathname.match(/^\/api\/v1\/pairs\/([A-Z0-9-]+)(?:\/(peer-target|peer-handoffs|claim|confirm|revoke|status|events|ws|ack|push-subscriptions|connector-link|connector-status|connector-disconnect|connector-health|connector-events|connector-ws))?$/i);
    const action = match?.[2]?.toLowerCase() ?? "";
    const mobileOperation = request.method === "GET" && url.pathname === "/api/v1/mobile/devices"
      || request.method === "POST" && (
        action === "claim" || url.pathname === "/api/v1/mobile/label"
        || url.pathname === "/api/v1/handoffs" || url.pathname === "/api/v1/handoffs/status"
      );
    const peerRequest = url.pathname.startsWith("/api/v2/");
    if (mobileOperation || peerRequest || action === "peer-target" || action === "peer-handoffs") {
      const blocked = await rejectMobileRelease(env);
      if (blocked) return withCors(blocked, request);
    }

    const connectorRequest = url.pathname === "/api/v1/connector-links/claim"
      || CONNECTOR_CONNECTION_ACTIONS.has(action)
      || ((action === "ack" || action === "events")
        && (url.searchParams.has("connector") || request.headers.has("x-qr-connector-id")));
    if (connectorRequest && approvedConnectorExtension(env) === "") {
      return withCors(json({ error: "connector_unavailable" }, 403), request);
    }

    if (request.method === "POST") {
      const rejected = checkHandoffPostPrerequisites(request, env, url, match);
      if (rejected) return withCors(rejected, request);
      if (createRequest && pairingCreationPaused(env)) {
        return withCors(pairingCreationUnavailable(), request);
      }

      if (createRequest) {
        try {
          invitationRequired = await readPairInvitationRequirement(env.DB);
          if (env.PAIR_ADMISSION_PROTOTYPE === "true") {
            const admission = await readAdmissionState(env.DB);
            if (admission?.enabled !== 1) return withCors(pairingCreationUnavailable(), request);
            admissionEpoch = admission.epoch;
          }
          if (invitationRequired && admissionEpoch === undefined) return withCors(pairingCreationUnavailable(), request);
        } catch {
          return withCors(pairingCreationUnavailable(), request);
        }
      }

      const pairAttempt = (createRequest && admissionEpoch === undefined) || match?.[2] === "claim";
      const sendAttempt = url.pathname === "/api/v1/handoffs" || action === "peer-handoffs" || peerRequest && url.pathname !== "/api/v2/ack";
      const subscriptionAttempt = url.pathname === "/api/v1/connector-links/claim" || match?.[2] === "push-subscriptions";
      if (pairAttempt || sendAttempt || subscriptionAttempt) {
        const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
        const key = pairAttempt ? ip : `${sendAttempt ? "send" : "subscription"}:ip:${ip}`;
        if (!await consumeRate(env, key)) return withCors(json({ error: "rate_limited" }, 429), request);
      }

      if (request.body) {
        const bounded = await boundedHandoffRequest(request);
        if (bounded instanceof Response) return withCors(bounded, request);
        request = bounded;
      }
    }

    if (peerRequest) {
      if (!["GET", "POST"].includes(request.method)) return json({error:"not_found"},404);
      if (pairingCreationPaused(env) && (url.pathname === "/api/v2/device" && request.method === "POST"
        || url.pathname.startsWith("/api/v2/invitations"))) return pairingCreationUnavailable();
      if (request.method === "POST" && (url.pathname === "/api/v2/device" || url.pathname.startsWith("/api/v2/invitations"))) {
        try {
          if (await readPairInvitationRequirement(env.DB)) return pairingCreationUnavailable();
        } catch {
          return pairingCreationUnavailable();
        }
      }
      return peerApi(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/v1/vapid-public-key") {
      return withCors(env.VAPID_PUBLIC_KEY ? json({ publicKey: env.VAPID_PUBLIC_KEY }) : json({ error: "push_unavailable" }, 503), request);
    }

    if (request.method === "POST" && url.pathname === "/api/v1/connector-links/claim") {
      return withCors(await claimExtensionConnector(request, env), request);
    }

    if (request.method === "GET" && url.pathname === "/api/v1/mobile/devices") {
      return withCors(await mobileDevices(request, env), request);
    }

    if (request.method === "POST" && url.pathname === "/api/v1/mobile/label") {
      return withCors(await updateMobileLabel(request, env), request);
    }

    if (request.method === "POST" && url.pathname === "/api/v1/pairs") {
      const payload = await request.json<unknown>().catch(() => null);
      const body = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      if (body['receiver'] === "extension") return withCors(json({ error: "extension_pairing_removed" }, 410), request);
      if (admissionEpoch !== undefined) {
        let invitation: string | undefined;
        if (invitationRequired) {
          try {
            const digest = await invitationDigest(body['invitation']);
            if (!digest || !await isUsablePairInvitation(env.DB, digest)) {
              return withCors(json({ error: "pair_invitation_required" }, 403), request);
            }
            invitation = digest;
          } catch {
            return withCors(pairingCreationUnavailable(), request);
          }
        }
        const siteKey = env.PAIRING_TURNSTILE_SITE_KEY?.trim();
        const secret = env.PAIRING_TURNSTILE_SECRET?.trim();
        const hostname = env.PAIRING_TURNSTILE_HOSTNAME?.trim();
        if (!siteKey || !secret || !hostname) return withCors(pairingCreationUnavailable(), request);
        const challengeRequired = () => withCors(json({ error: "pairing_proof_required", siteKey }, 428), request);
        if (!hasPairAdmissionProof(body['proof'])) return challengeRequired();
        const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
        if (!await consumeRate(env, ip)) return withCors(json({ error: "rate_limited" }, 429), request);
        const proof = await verifyPairAdmissionProof(body['proof'], { secret, hostname });
        if (proof.status === "unavailable") return withCors(pairingCreationUnavailable(), request);
        if (proof.status === "invalid") return challengeRequired();
        return createReservedWebPair(request, env, body, admissionEpoch, proof, invitation);
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const code = createPairCode();
        const response = await pairStub(env, code).fetch("https://pair.internal/create", jsonRequest({ ...body, code }));
        if (response.status !== 409) return withPairCookie(response, request, code);
      }
      return withCors(json({ error: "try_again" }, 503), request);
    }

    if (match) {
      const code = normalizePairCode(match[1] ?? "");
      if (!code) return withCors(json({ error: "invalid_code" }, 400), request);
      const action = match[2] ?? "status";
      const webToken = cookieValue(request, `qr_pair_${code}`);
      if (action === "peer-target" || action === "peer-handoffs") {
        if (request.method !== (action === "peer-target" ? "GET" : "POST")) return json({error:"not_found"},404);
        const member = await webMembership(env, code, webToken);
        if (!member || request.headers.has("authorization")) return json({error:"unauthorized"},401);
        if (request.method === "POST" && !await consumeRate(env, "send:receiver:" + member.receiverId)) {
          return json({error:"rate_limited"},429);
        }
        return legacyPeer(request, env, code, member.receiverId);
      }
      if (env.PAIR_ADMISSION_PROTOTYPE === "true"
          && ((action === "status" && request.method === "GET") || ((action === "claim" || action === "confirm" || action === "revoke") && request.method === "POST"))) {
        try {
          const slot = await readAdmissionSlot(env.DB, code);
          if (slot) {
            const result = action === "status"
              ? await reservedPairStatus(request, env, slot, webToken)
              : action === "claim" ? await claimReservedPair(request, env, slot)
                : action === "revoke" ? await revokeReservedPair(request, env, slot, webToken)
                  : await confirmReservedPair(request, env, slot, webToken);
            return action === "revoke" && result.ok && webToken && !bearerToken(request)
              ? clearPairCookie(result, request, code) : withCors(result, request);
          }
        } catch {
          return withCors(pairingCreationUnavailable(), request);
        }
      }
      if (action === "push-subscriptions" && request.method === "POST") return withCors(await saveWebPushSubscription(request, env, code, webToken), request);
      if (action === "connector-link" && request.method === "POST") return withCors(await createConnectorLink(request, env, code, webToken), request);
      if (action === "connector-status" && request.method === "GET") return withCors(await connectorStatus(env, code, webToken), request);
      if (action === "connector-disconnect" && request.method === "POST") return withCors(await disconnectConnector(request, env, code, webToken), request);
      if (action === "connector-health" && request.method === "GET") return withCors(await connectorHealth(env, code, url.searchParams.get("connector") ?? "", bearerToken(request)), request);
      if (action === "connector-events") {
        const connectorId = url.searchParams.get("connector") ?? "";
        if (!connectorId || !bearerToken(request)) return withCors(json({ error: "unauthorized" }, 401), request);
        const forwardUrl = new URL("https://pair.internal/events");
        forwardUrl.search = url.search;
        const headers = new Headers(request.headers);
        headers.set("x-qr-connector-id", connectorId);
        headers.delete("host");
        return withCors(await pairStub(env, code).fetch(new Request(forwardUrl, { headers })), request);
      }
      if (action === "ack" && request.method === "POST" && url.searchParams.get("connector")) {
        const connectorId = url.searchParams.get("connector") ?? "";
        const token = bearerToken(request);
        if (!connectorId || !token) return withCors(json({ error: "unauthorized" }, 401), request);
        const headers = new Headers(request.headers);
        headers.set("x-qr-connector-id", connectorId);
        headers.delete("host");
        return withCors(await pairStub(env, code).fetch(new Request("https://pair.internal/ack", { method: "POST", headers, body: request.body })), request);
      }
      if (action === "connector-ws") {
        const connectorId = url.searchParams.get("connector") ?? "";
        const connectorToken = connectorProtocolToken(request);
        if (!connectorId || !connectorToken) return withCors(json({ error: "unauthorized" }, 401), request);
        const forwardUrl = new URL("https://pair.internal/connector-ws");
        const headers = new Headers(request.headers);
        headers.delete("host");
        headers.set("x-qr-connector-id", connectorId);
        headers.set("x-qr-connector-token", connectorToken);
        return withCors(await pairStub(env, code).fetch(new Request(forwardUrl, { headers })), request);
      }
      if (action === "events") {
        const token = bearerToken(request) || webToken;
        const receiverId = url.searchParams.get("receiver") ?? await receiverIdFromPair(env, code);
        const membership = token && receiverId ? await env.DB.prepare("SELECT p.id FROM receivers r JOIN pairings p ON p.web_receiver_id = r.id WHERE r.id = ? AND r.token_hash = ? AND r.kind = 'web' AND r.revoked_at IS NULL AND p.id = ? AND p.revoked_at IS NULL").bind(receiverId, await hashToken(token), code).first() : null;
        if (!membership) return withCors(json({ error: "unauthorized" }, 401), request);
      }
      const forwardUrl = new URL(`https://pair.internal/${action}`);
      forwardUrl.search = url.search;
      const headers = new Headers(request.headers);
      headers.delete("host");
      if (action === "status" && webToken && !bearerToken(request)) {
        headers.set("authorization", `Bearer ${webToken}`);
        headers.set("x-qr-role", "web");
      }
      if (action === "ws" && request.method === "GET") {
        if (request.headers.get("Upgrade") !== "websocket") return withCors(json({ error: "upgrade_required" }, 426), request);
        const origin = request.headers.get("Origin");
        if (origin && origin !== url.origin) return withCors(json({ error: "unauthorized" }, 401), request);
        if (!await webMembership(env, code, webToken)) return withCors(json({ error: "unauthorized" }, 401), request);
        const source = webSocketSource(request.headers.get("CF-Connecting-IP"));
        const sourceKey = await hashToken(source);
        if (!await consumeRate(env, `web-socket:source:${sourceKey}`)) return withCors(webSocketUnavailable(), request);
        headers.set("x-qr-web-socket-source", sourceKey);
      }
      if ((action === "ws" || action === "ack") && webToken) headers.set("x-qr-web-token", webToken);
      let forwardedBody: BodyInit | null | undefined = request.method === "GET" ? undefined : request.body;
      if ((action === "confirm" || action === "revoke") && webToken && !bearerToken(request)) {
        const body = await request.json<Record<string, unknown>>().catch(() => ({}));
        forwardedBody = JSON.stringify({ ...body, role: "web", token: webToken });
        headers.set("content-type", "application/json");
      }
      const room = pairStub(env, code);
      const forwarded = new Request(forwardUrl, { method: request.method, headers, body: forwardedBody ?? null });
      const revokeRequest = action === "revoke" && request.method === "POST" ? forwarded.clone() : null;
      const response = await room.fetch(forwarded);
      if (response.status === 404 && ((action === "status" && request.method === "GET") || revokeRequest)) {
        try {
          const retired = await retiredPairResponse(env, code, request, webToken, revokeRequest);
          if (retired) {
            return revokeRequest && webToken && !bearerToken(request)
              ? clearPairCookie(retired, request, code) : withCors(retired, request);
          }
        } catch {
          return withCors(json({ error: "pairing_retry_pending" }, 503), request);
        }
      }
      if (action === "status" && response.ok) {
        const status = await response.clone().json<{ status: string; attemptId?: string; receiverId?: string }>();
        if (status.status === "revoked") {
          // A previously deployed room can report its local transition before D1 persisted it.
          try {
            const persisted = status.attemptId && await env.DB.prepare(
              "SELECT id FROM pairings WHERE id = ? AND web_receiver_id = ? AND revoked_at IS NOT NULL"
            ).bind(code, status.attemptId).first();
            if (!persisted) return withCors(json({ error: "pairing_retry_pending" }, 503), request);
            return withCors(revokedPairStatus(code, status.attemptId, status.receiverId), request);
          } catch {
            return withCors(json({ error: "pairing_retry_pending" }, 503), request);
          }
        }
      }
      if (action === "revoke" && response.ok) {
        const headers = new Headers(response.headers);
        if (headers.get(REVOKE_PERSISTED_HEADER) !== "1") {
          // A room running the previous version still leaves D1 to the Worker.
          try {
            if (!revokeRequest || !await finishLegacyRevocation(env, code, room, revokeRequest)) {
              return withCors(json({ error: "pairing_retry_pending" }, 503), request);
            }
          } catch {
            return withCors(json({ error: "pairing_retry_pending" }, 503), request);
          }
        } else if (revokeRequest?.body) {
          void revokeRequest.body.cancel().catch(() => {});
        }
        headers.delete(REVOKE_PERSISTED_HEADER);
        const result = new Response(response.body, { status: response.status, headers });
        return webToken && !bearerToken(request) ? clearPairCookie(result, request, code) : withCors(result, request);
      }
      return withCors(response, request);
    }

    if (request.method === "POST" && url.pathname === "/api/v1/handoffs/status") return withCors(await handoffStatuses(request, env), request);
    if (request.method === "POST" && url.pathname === "/api/v1/handoffs") return withCors(await sendHandoff(request, env), request);
    return withCors(json({ error: "not_found" }, 404), request);
  }
} satisfies ExportedHandler<Env>;

function checkHandoffPostPrerequisites(request: Request, env: Env, url: URL, pair: RegExpMatchArray | null): Response | null {
  if (url.pathname.startsWith("/api/v2/") || pair?.[2] === "peer-handoffs") {
    if ((pair || !request.headers.has("authorization") && url.pathname !== "/api/v2/device")
        && request.headers.get("origin") !== url.origin) return json({error:"forbidden_origin"},403);
    return checkPairingJsonRequest(request, url);
  }
  switch (url.pathname) {
    case "/api/v1/pairs":
      if (extensionOriginId(request)) return json({ error: "extension_pairing_removed" }, 410);
      return checkPairingJsonRequest(request, url);
    case "/api/v1/connector-links/claim": {
      const extensionId = extensionOriginId(request);
      if (!extensionId) return json({ error: "unauthorized" }, 401);
      const approved = approvedConnectorExtension(env);
      return approved !== null && extensionId !== approved ? json({ error: "unapproved_extension" }, 403) : null;
    }
    case "/api/v1/mobile/label":
    case "/api/v1/handoffs":
      return isOpaqueToken(bearerToken(request)) ? null : json({ error: "unauthorized" }, 401);
    case "/api/v1/handoffs/status":
      return isOpaqueToken(bearerToken(request)) ? null : json({ error: "invalid_request" }, 400);
  }

  if (!pair) return json({ error: "not_found" }, 404);
  const code = normalizePairCode(pair[1] ?? "");
  if (!code) return json({ error: "invalid_code" }, 400);

  switch (pair[2]) {
    case "claim":
      return checkPairingJsonRequest(request, url);
    case "confirm":
    case "revoke":
      // Deployed mobile clients send their pairing credential in the JSON.
      return null;
    case "ack": {
      if (url.searchParams.get("connector") || request.headers.get("x-qr-connector-id")) {
        return isOpaqueToken(bearerToken(request)) ? null : json({ error: "unauthorized" }, 401);
      }
      const webToken = cookieValue(request, `qr_pair_${code}`) || request.headers.get("x-qr-web-token") || "";
      return isOpaqueToken(webToken) ? null : json({ error: "unauthorized" }, 401);
    }
    case "push-subscriptions":
    case "connector-link":
    case "connector-disconnect":
      return isOpaqueToken(cookieValue(request, `qr_pair_${code}`)) ? null : json({ error: "unauthorized" }, 401);
    default:
      return json({ error: "not_found" }, 404);
  }
}

function checkPairingJsonRequest(request: Request, url: URL): Response | null {
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site" || (origin !== null && origin !== url.origin)) {
    return json({ error: "forbidden_origin" }, 403);
  }

  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json" ? null : json({ error: "unsupported_media_type" }, 415);
}

async function boundedHandoffRequest(request: Request): Promise<Request | Response> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_HANDOFF_REQUEST_BYTES) {
    return json({ error: "request_too_large" }, 413);
  }

  const reader = request.body!.getReader();
  const bytes = new Uint8Array(MAX_HANDOFF_REQUEST_BYTES);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.byteLength - size) {
        void reader.cancel().catch(() => {});
        return json({ error: "request_too_large" }, 413);
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    return new Request(request, { body: bytes.subarray(0, size), headers });
  } catch {
    return json({ error: "invalid_request" }, 400);
  } finally {
    reader.releaseLock();
  }
}

async function consumeRate(env: Env, key: string): Promise<boolean> {
  const room = env.PAIR_DO.get(env.PAIR_DO.idFromName(`rate:${key}`));
  return (await room.fetch("https://pair.internal/rate", { method: "POST" })).ok;
}

async function sendHandoff(request: Request, env: Env) {
  const token = bearerToken(request);
  const body = await request.json<Record<string, unknown>>().catch(() => null);
  if (!token || !body) return json({ error: "unauthorized" }, 401);
  const data = validatePayload(body['data']);
  if (!data) return json({ error: "invalid_request" }, 400);
  const tokenHash = await hashToken(token);
  const receiver = await env.DB.prepare("SELECT id FROM receivers WHERE token_hash = ? AND kind = 'mobile' AND revoked_at IS NULL").bind(tokenHash).first<{ id: string }>();
  if (!receiver) return json({ error: "unauthorized" }, 401);
  if (!await consumeRate(env, `send:receiver:${receiver.id}`)) return json({ error: "rate_limited" }, 429);
  const pairings = await env.DB.prepare("SELECT p.id, r.label FROM pairings p JOIN receivers r ON r.id = p.web_receiver_id WHERE p.mobile_receiver_id = ? AND p.revoked_at IS NULL AND r.revoked_at IS NULL ORDER BY p.created_at, p.id LIMIT ?").bind(receiver.id, MAX_ACTIVE_PAIRINGS + 1).all<{ id: string; label: string }>();
  if (pairings.results.length > MAX_ACTIVE_PAIRINGS) return json({ error: "pair_limit_exceeded" }, 409);
  if (!pairings.results.length) return json({ error: "not_paired" }, 409);
  const deliveries = await Promise.all(pairings.results.map(async (pairing) => {
    const response = await pairStub(env, pairing.id).fetch("https://pair.internal/handoffs", jsonRequest({ senderId: receiver.id, data }));
    if (!response.ok) return null;
    const result = await response.json<{ event?: { id?: string } }>().catch((): { event?: { id?: string } } => ({}));
    const eventId = result.event?.id;
    return typeof eventId === "string" ? { code: pairing.id, eventId, label: pairing.label } : null;
  }));
  const handoffs = deliveries.filter((delivery): delivery is { code: string; eventId: string; label: string } => Boolean(delivery));
  if (handoffs.length !== pairings.results.length) return json({ error: "delivery_failed" }, 503);
  return json({ status: "pending", handoffs, total: handoffs.length }, 202);
}

async function handoffStatuses(request: Request, env: Env) {
  const token = bearerToken(request);
  const body = await request.json<Record<string, unknown>>().catch(() => null);
  if (!token || !body || !Array.isArray(body['handoffs']) || body['handoffs'].length === 0 || body['handoffs'].length > MAX_ACTIVE_PAIRINGS) return json({ error: "invalid_request" }, 400);
  const mobile = await env.DB.prepare("SELECT id FROM receivers WHERE token_hash = ? AND kind = 'mobile' AND revoked_at IS NULL").bind(await hashToken(token)).first<{ id: string }>();
  if (!mobile) return json({ error: "unauthorized" }, 401);
  const tracked = await Promise.all(body['handoffs'].map(async (value) => {
    const item = value && typeof value === "object" ? value as Record<string, unknown> : {};
    const code = typeof item['code'] === "string" ? normalizePairCode(item['code']) : null;
    const eventId = typeof item['eventId'] === "string" ? item['eventId'] : "";
    if (!code || !eventId) return null;
    const membership = await env.DB.prepare("SELECT id FROM pairings WHERE id = ? AND mobile_receiver_id = ? AND revoked_at IS NULL").bind(code, mobile.id).first<{ id: string }>();
    if (!membership) return { code, eventId, status: "expired" as const };
    const response = await pairStub(env, code).fetch("https://pair.internal/handoff-status", jsonRequest({ senderId: mobile.id, eventId }));
    const result = await response.json<{ status?: "pending" | "acknowledged" | "expired" }>().catch((): { status?: "pending" | "acknowledged" | "expired" } => ({}));
    return { code, eventId, status: result.status === "acknowledged" || result.status === "pending" ? result.status : "expired" as const };
  }));
  const handoffs = tracked.filter((item): item is { code: string; eventId: string; status: "pending" | "acknowledged" | "expired" } => Boolean(item));
  const acknowledged = handoffs.filter((item) => item.status === "acknowledged").length;
  const expired = handoffs.filter((item) => item.status === "expired").length;
  return json({ total: handoffs.length, acknowledged, pending: handoffs.length - acknowledged - expired, expired, handoffs });
}

async function updateMobileLabel(request: Request, env: Env) {
  const token = bearerToken(request);
  const body = await request.json<Record<string, unknown>>().catch(() => null);
  if (!token || !body) return json({ error: "unauthorized" }, 401);
  const label = validateLabel(body['label'], "");
  if (!label) return json({ error: "invalid_label" }, 400);
  const result = await env.DB.prepare("UPDATE receivers SET label = ? WHERE token_hash = ? AND kind = 'mobile' AND revoked_at IS NULL").bind(label, await hashToken(token)).run();
  return result.meta.changes === 1 ? json({ label }) : json({ error: "unauthorized" }, 401);
}

async function mobileDevices(request: Request, env: Env) {
  const token = bearerToken(request);
  if (!token) return json({ error: "unauthorized" }, 401);
  const mobile = await env.DB.prepare("SELECT id FROM receivers WHERE token_hash = ? AND kind = 'mobile' AND revoked_at IS NULL").bind(await hashToken(token)).first<{ id: string }>();
  if (!mobile) return json({ error: "unauthorized" }, 401);
  const devices = await env.DB.prepare(`
    SELECT p.id, p.web_receiver_id AS attemptId, r.label, p.created_at AS createdAt
    FROM pairings p JOIN receivers r ON r.id = p.web_receiver_id
    WHERE p.mobile_receiver_id = ? AND p.revoked_at IS NULL AND r.revoked_at IS NULL
    ORDER BY p.created_at DESC
  `).bind(mobile.id).all<{ id: string; attemptId: string; label: string; createdAt: number }>();
  return json({ deviceCount: devices.results.length, devices: devices.results });
}

async function saveWebPushSubscription(request: Request, env: Env, code: string, webToken: string) {
  const membership = await webMembership(env, code, webToken);
  if (!membership) return json({ error: "unauthorized" }, 401);
  if (!await consumeRate(env, `subscription:receiver:${membership.receiverId}`)) return json({ error: "rate_limited" }, 429);
  const body = await request.json<Record<string, unknown>>().catch(() => null);
  const subscription = parsePushSubscription(body?.['subscription']);
  if (!subscription) return json({ error: "invalid_subscription" }, 400);
  if (!await saveWebPushChannel(env, code, membership.receiverId, subscription)) return json({ error: "push_subscription_unavailable" }, 409);
  return json({ status: "subscribed" }, 201);
}

async function createConnectorLink(request: Request, env: Env, code: string, webToken: string) {
  const membership = await webMembership(env, code, webToken);
  if (!membership) return json({ error: "unauthorized" }, 401);
  const body = await request.json<Record<string, unknown>>().catch(() => null);
  const extensionId = typeof body?.['extensionId'] === "string" ? body['extensionId'] : "";
  const approvedExtension = approvedConnectorExtension(env);
  const direct = approvedExtension !== null;
  if (!isExtensionId(extensionId) || (direct && body?.['delivery'] !== CONNECTOR_LINK_PROTOCOL)) {
    return json({ error: "invalid_extension" }, 400);
  }
  if (direct && extensionId !== approvedExtension) return json({ error: "unapproved_extension" }, 403);
  const token = (direct ? CONNECTOR_LINK_PREFIX : "") + createOpaqueToken();
  const now = Date.now();
  const inserted = await env.DB.prepare(`INSERT INTO connector_link_tokens
    (token_hash, receiver_id, pairing_id, extension_id, expires_at, created_at)
    SELECT ?1, r.id, p.id, ?4, ?5, ?6 FROM pairings p JOIN receivers r ON r.id = p.web_receiver_id
    WHERE p.id = ?3 AND r.id = ?2 AND p.revoked_at IS NULL AND r.kind = 'web' AND r.revoked_at IS NULL`)
    .bind(await hashToken(token), membership.receiverId, code, extensionId, now + CONNECTOR_LINK_TTL_MS, now).run();
  if (inserted?.meta.changes !== 1) return json({ error: "unauthorized" }, 401);
  return json({ token, delivery: direct ? CONNECTOR_LINK_PROTOCOL : "page-bridge", expiresAt: now + CONNECTOR_LINK_TTL_MS });
}

async function connectorStatus(env: Env, code: string, webToken: string) {
  const membership = await webMembership(env, code, webToken);
  if (!membership) return json({ error: "unauthorized" }, 401);
  if (approvedConnectorExtension(env) === "") return json({ connector: null });
  const connector = await env.DB.prepare("SELECT id, extension_id, label, created_at, last_seen_at FROM receiver_connectors WHERE receiver_id = ? AND extension_id = COALESCE(?, extension_id) AND revoked_at IS NULL ORDER BY last_seen_at DESC LIMIT 1").bind(membership.receiverId, approvedConnectorExtension(env)).first<{ id: string; extension_id: string; label: string; created_at: number; last_seen_at: number }>();
  return json({ connector: connector ? { id: connector.id, extensionId: connector.extension_id, label: connector.label, createdAt: connector.created_at, lastSeenAt: connector.last_seen_at } : null });
}

async function connectorHealth(env: Env, code: string, connectorId: string, token: string) {
  if (!connectorId || !token) return json({ error: "unauthorized" }, 401);
  const connector = await env.DB.prepare("SELECT c.id FROM receiver_connectors c JOIN receivers r ON r.id = c.receiver_id JOIN pairings p ON p.web_receiver_id = r.id WHERE c.id = ? AND c.token_hash = ? AND c.extension_id = COALESCE(?, c.extension_id) AND c.revoked_at IS NULL AND r.revoked_at IS NULL AND p.id = ? AND p.revoked_at IS NULL").bind(connectorId, await hashToken(token), approvedConnectorExtension(env), code).first<{ id: string }>();
  return connector ? json({ status: "active" }) : json({ error: "unauthorized" }, 401);
}

async function disconnectConnector(request: Request, env: Env, code: string, webToken: string) {
  const membership = await webMembership(env, code, webToken);
  if (!membership) return json({ error: "unauthorized" }, 401);
  const body = await request.json<Record<string, unknown>>().catch(() => null);
  const extensionId = typeof body?.['extensionId'] === "string" ? body['extensionId'] : "";
  if (!isExtensionId(extensionId)) return json({ error: "invalid_extension" }, 400);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE connector_link_tokens SET used_at = ? WHERE receiver_id = ? AND extension_id = ? AND used_at IS NULL").bind(now, membership.receiverId, extensionId),
    env.DB.prepare("UPDATE receiver_delivery_channels SET revoked_at = ? WHERE connector_id IN (SELECT id FROM receiver_connectors WHERE receiver_id = ? AND extension_id = ? AND revoked_at IS NULL) AND revoked_at IS NULL").bind(now, membership.receiverId, extensionId),
    env.DB.prepare("UPDATE receiver_connectors SET revoked_at = ? WHERE receiver_id = ? AND extension_id = ? AND revoked_at IS NULL").bind(now, membership.receiverId, extensionId)
  ]);
  await pairStub(env, code).fetch("https://pair.internal/disconnect-connectors", jsonRequest({}));
  return json({ status: "disconnected" });
}

async function claimExtensionConnector(request: Request, env: Env) {
  const extensionId = extensionOriginId(request);
  const body = await request.json<Record<string, unknown>>().catch(() => null);
  const token = typeof body?.['token'] === "string" ? body['token'] : "";
  const subscription = parsePushSubscription(body?.['subscription']);
  if (!extensionId || !token || !subscription || body?.['extensionId'] !== extensionId) return json({ error: "unauthorized" }, 401);
  const approvedExtension = approvedConnectorExtension(env);
  const direct = approvedExtension !== null;
  if (direct && extensionId !== approvedExtension) return json({ error: "unapproved_extension" }, 403);
  if (direct !== token.startsWith(CONNECTOR_LINK_PREFIX)) return json({ error: "link_expired" }, 410);
  const now = Date.now();
  const tokenHash = await hashToken(token);
  const eligibleLink = "SELECT t.receiver_id, t.pairing_id FROM connector_link_tokens t JOIN pairings p ON p.id = t.pairing_id JOIN receivers r ON r.id = t.receiver_id WHERE t.token_hash = ?1 AND t.expires_at > ?2 AND t.extension_id = ?3 AND t.used_at IS NULL AND p.revoked_at IS NULL AND r.revoked_at IS NULL";
  const link = await env.DB.prepare(eligibleLink).bind(tokenHash, now, extensionId).first<{ receiver_id: string; pairing_id: string }>();
  if (!link) return json({ error: "link_expired" }, 410);
  if (!await consumeRate(env, `subscription:receiver:${link.receiver_id}`)) return json({ error: "rate_limited" }, 429);

  const connectorId = crypto.randomUUID();
  const connectorToken = createOpaqueToken();
  const connectorTokenHash = await hashToken(connectorToken);
  // The link remains eligible only until the last statement in this atomic D1 batch.
  const [, , inserted] = await env.DB.batch([
    env.DB.prepare(`UPDATE receiver_delivery_channels SET revoked_at = ?2 WHERE connector_id IN (SELECT id FROM receiver_connectors WHERE receiver_id = ?4 AND extension_id = ?3 AND revoked_at IS NULL) AND revoked_at IS NULL AND EXISTS (${eligibleLink})`).bind(tokenHash, now, extensionId, link.receiver_id),
    env.DB.prepare(`UPDATE receiver_connectors SET revoked_at = ?2 WHERE receiver_id = ?4 AND extension_id = ?3 AND revoked_at IS NULL AND EXISTS (${eligibleLink})`).bind(tokenHash, now, extensionId, link.receiver_id),
    env.DB.prepare(`INSERT INTO receiver_connectors (id, receiver_id, token_hash, extension_id, label, created_at, last_seen_at) SELECT ?4, receiver_id, ?5, ?3, 'Chrome connector', ?2, ?2 FROM (${eligibleLink})`).bind(tokenHash, now, extensionId, connectorId, connectorTokenHash),
    env.DB.prepare(`UPDATE receiver_delivery_channels SET revoked_at = ?2 WHERE endpoint = ?4 AND p256dh = ?5 AND auth = ?6 AND kind = 'extension_push' AND revoked_at IS NULL AND EXISTS (${eligibleLink})`).bind(tokenHash, now, extensionId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth),
    env.DB.prepare(`INSERT INTO receiver_delivery_channels (id, receiver_id, connector_id, kind, endpoint, p256dh, auth, created_at, updated_at) SELECT ?4, receiver_id, ?5, 'extension_push', ?6, ?7, ?8, ?2, ?2 FROM (${eligibleLink})`).bind(tokenHash, now, extensionId, crypto.randomUUID(), connectorId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth),
    env.DB.prepare(`UPDATE connector_link_tokens SET used_at = ?2 WHERE token_hash = ?1 AND EXISTS (${eligibleLink})`).bind(tokenHash, now, extensionId)
  ]);
  if (inserted?.meta.changes !== 1) return json({ error: "link_expired" }, 410);
  return json({ connector: { id: connectorId, token: connectorToken, code: link.pairing_id, extensionId } }, 201);
}

async function saveWebPushChannel(env: Env, code: string, receiverId: string, subscription: PushSubscriptionInput) {
  const now = Date.now();
  const saved = await env.DB.prepare(`INSERT INTO receiver_delivery_channels (id, receiver_id, kind, endpoint, p256dh, auth, created_at, updated_at)
    SELECT ?1, ?2, 'web_push', ?3, ?4, ?5, ?6, ?6
    WHERE EXISTS (SELECT 1 FROM pairings p JOIN receivers r ON r.id = p.web_receiver_id
      WHERE p.id = ?8 AND r.id = ?2 AND p.revoked_at IS NULL AND r.kind = 'web' AND r.revoked_at IS NULL)
      AND (EXISTS (SELECT 1 FROM receiver_delivery_channels WHERE receiver_id = ?2 AND kind = 'web_push' AND endpoint = ?3 AND revoked_at IS NULL)
        OR (SELECT COUNT(*) FROM receiver_delivery_channels WHERE receiver_id = ?2 AND kind = 'web_push' AND revoked_at IS NULL) < ?7)
    ON CONFLICT(endpoint) WHERE revoked_at IS NULL DO UPDATE
    SET receiver_id = excluded.receiver_id, p256dh = excluded.p256dh, auth = excluded.auth, updated_at = MAX(excluded.updated_at, receiver_delivery_channels.updated_at + 1)
    WHERE receiver_delivery_channels.kind = 'web_push' AND (receiver_delivery_channels.receiver_id = excluded.receiver_id
      OR (receiver_delivery_channels.p256dh = excluded.p256dh AND receiver_delivery_channels.auth = excluded.auth))`)
    .bind(crypto.randomUUID(), receiverId, subscription.endpoint, subscription.keys.p256dh,
      subscription.keys.auth, now, MAX_WEB_PUSH_CHANNELS, code).run();
  return saved.meta.changes === 1;
}

async function webMembership(env: Env, code: string, token: string) {
  if (!token) return null;
  return env.DB.prepare("SELECT p.web_receiver_id AS receiverId FROM receivers r JOIN pairings p ON p.web_receiver_id = r.id WHERE r.id = ? AND r.token_hash = ? AND r.kind = 'web' AND r.revoked_at IS NULL AND p.id = ? AND p.revoked_at IS NULL").bind(
    await receiverIdFromPair(env, code), await hashToken(token), code
  ).first<{ receiverId: string }>();
}

async function receiverIdFromPair(env: Env, code: string) {
  return (await env.DB.prepare("SELECT web_receiver_id FROM pairings WHERE id = ? AND revoked_at IS NULL").bind(code).first<{ web_receiver_id: string }>())?.web_receiver_id ?? "";
}

function parsePushSubscription(value: unknown): PushSubscriptionInput | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const endpoint = typeof item['endpoint'] === "string" ? item['endpoint'] : "";
  const keys = item['keys'];
  if (!keys || typeof keys !== "object" || !("p256dh" in keys) || !("auth" in keys)) return null;
  if (!approvedPushEndpoint(endpoint) || typeof keys['p256dh'] !== "string" || typeof keys['auth'] !== "string" || keys['p256dh'].length > 1024 || keys['auth'].length > 512) return null;
  return { endpoint, keys: { p256dh: keys['p256dh'], auth: keys['auth'] } };
}

function isOpaqueToken(value: string) { return /^[A-Za-z0-9_-]{43}$/.test(value); }
function isExtensionId(value: string) { return /^[a-p]{32}$/.test(value); }
function extensionOriginId(request: Request) {
  return request.headers.get("origin")?.match(/^chrome-extension:\/\/([a-p]{32})$/)?.[1] ?? "";
}

async function finishLegacyRevocation(env: Env, code: string, room: DurableObjectStub, request: Request) {
  const body = await request.json<Record<string, unknown>>();
  const { role, token } = body;
  if ((role !== "web" && role !== "mobile") || typeof token !== "string") return false;
  const response = await room.fetch("https://pair.internal/status", {
    headers: { authorization: `Bearer ${token}`, "x-qr-role": role },
  });
  if (!response.ok) return false;
  const { status, attemptId, receiverId } = await response.json<Record<string, unknown>>();
  if (status !== "revoked" || typeof attemptId !== "string" || typeof receiverId !== "string"
    || (role === "web" && attemptId !== receiverId)) return false;
  return revokePersistedPair(env, code, {
    webId: attemptId, ...(role === "mobile" ? { mobileId: receiverId } : {}), requestedAt: Date.now(),
  });
}

async function revokePersistedPair(env: Env, code: string, generation: { webId: string; mobileId?: string; requestedAt: number }) {
  const match = "id = ?1 AND web_receiver_id = ?2 AND (?3 IS NULL OR mobile_receiver_id = ?3)";
  const pair = `SELECT web_receiver_id FROM pairings WHERE ${match}`;
  const identity = [code, generation.webId, generation.mobileId ?? null] as const;
  const now = generation.requestedAt;
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE pairings SET revoked_at = ?4 WHERE ${match} AND revoked_at IS NULL`).bind(...identity, now),
    env.DB.prepare(`UPDATE connector_link_tokens SET used_at = ?4 WHERE pairing_id = ?1 AND receiver_id = (${pair}) AND used_at IS NULL`).bind(...identity, now),
    env.DB.prepare(`UPDATE receiver_delivery_channels SET revoked_at = ?4 WHERE receiver_id = (${pair}) AND revoked_at IS NULL`).bind(...identity, now),
    env.DB.prepare(`UPDATE receiver_connectors SET revoked_at = ?4 WHERE receiver_id = (${pair}) AND revoked_at IS NULL`).bind(...identity, now),
    env.DB.prepare(`UPDATE receivers SET revoked_at = ?4 WHERE id = (${pair}) AND revoked_at IS NULL`).bind(...identity, now),
    env.DB.prepare(`SELECT id FROM pairings WHERE ${match} AND revoked_at IS NOT NULL`).bind(...identity),
  ]);
  return results[5]?.results.length === 1;
}

async function reservedPairStatus(request: Request, env: Env, slot: AdmissionSlotLookup, webToken: string): Promise<Response> {
  const bearer = bearerToken(request);
  const role = bearer ? request.headers.get("x-qr-role") : webToken ? "web" : null;
  const isWeb = role === "web";
  const id = isWeb ? slot.receiverId : role === "mobile" ? slot.mobileId : null;
  const tokenHash = isWeb ? slot.tokenHash : slot.mobileHash;
  const token = bearer || webToken;
  if (!token || !id || !tokenHash || tokenHash !== await hashToken(token)) return json({ error: "unauthorized" }, 401);
  if (role === "mobile") {
    const blocked = await rejectMobileRelease(env);
    if (blocked) return blocked;
  }
  const attemptId = request.headers.get("x-qr-pair-attempt");
  if (attemptId !== null && attemptId !== slot.receiverId) return json({ error: "pair_attempt_changed" }, 409);
  if (slot.roomInitializationPending === 1) return json({ error: "pairing_retry_pending" }, 503);
  return json({
    status: slot.expiresAt <= Date.now() ? "expired" : "pending",
    code: slot.code, phrase: slot.phrase, expiresAt: slot.expiresAt, receiverId: id,
    attemptId: slot.receiverId, selfConfirmed: (isWeb ? slot.webConfirmed : slot.mobileConfirmed) === 1,
    peerLabel: isWeb ? slot.mobileLabel : slot.label,
    peerConfirmed: (isWeb ? slot.mobileConfirmed : slot.webConfirmed) === 1,
  });
}

async function claimReservedPair(request: Request, env: Env, slot: AdmissionSlot): Promise<Response> {
  if (slot.expiresAt <= Date.now()) return json({ error: "expired" }, 410);
  if (slot.mobileId) return json({ error: "already_claimed" }, 409);
  const body = await request.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const existingId = typeof body['mobileReceiverId'] === "string" ? body['mobileReceiverId'] : "";
  const existingToken = typeof body['mobileToken'] === "string" ? body['mobileToken'] : "";
  if (Boolean(existingId) !== Boolean(existingToken)) return json({ error: "unauthorized" }, 401);
  const token = existingToken || createOpaqueToken();
  const tokenHash = await hashToken(token);
  let id = crypto.randomUUID() as string;
  let label = validateLabel(body['label'], "このスマホ");
  if (existingId) {
    const saved = await env.DB.prepare(
      "SELECT id, label FROM receivers WHERE id = ? AND token_hash = ? AND kind = 'mobile' AND revoked_at IS NULL",
    ).bind(existingId, tokenHash).first<{ id: string; label: string }>();
    if (!saved) return json({ error: "unauthorized" }, 401);
    id = saved.id;
    label = saved.label;
  }
  const claimed = await claimAdmissionSlot(env.DB, slot, { id, tokenHash, label, existing: Boolean(existingId) });
  if (!claimed) {
    const current = await readAdmissionSlot(env.DB, slot.code);
    if (!current || current.generation !== slot.generation || current.receiverId !== slot.receiverId
      || current.expiresAt <= Date.now()) return json({ error: "expired" }, 410);
    return current.mobileId ? json({ error: "already_claimed" }, 409) : json({ error: "unauthorized" }, 401);
  }
  return json({ code: slot.code, phrase: slot.phrase, expiresAt: slot.expiresAt, receiverId: id, attemptId: slot.receiverId, token });
}

async function confirmReservedPair(request: Request, env: Env, slot: AdmissionSlot, webToken: string): Promise<Response> {
  const body = await request.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const useCookie = webToken && !bearerToken(request);
  const role = useCookie ? "web" : body['role'];
  if (role !== "web" && role !== "mobile") return json({ error: "unauthorized" }, 401);
  const token = useCookie ? webToken : typeof body['token'] === "string" ? body['token'] : "";
  const digest = await hashToken(token);
  if (!token || digest !== (role === "web" ? slot.tokenHash : slot.mobileHash)) return json({ error: "unauthorized" }, 401);
  if (role === "mobile") {
    const blocked = await rejectMobileRelease(env);
    if (blocked) return blocked;
  }
  const attemptId = body['attemptId'] ?? request.headers.get("x-qr-pair-attempt");
  if (attemptDoesNotMatch(env, attemptId, slot.receiverId)) return json({ error: "pair_attempt_changed" }, 409);
  const result = await confirmAdmissionSlot(env.DB, slot, role, digest, MAX_ACTIVE_PAIRINGS, PAIR_PERSIST_RETRY_MS)
    .catch((error: unknown) => {
      if (!pairStorageAtCapacity(error)) throw error;
      return "unavailable" as const;
    });
  if (result === "prepared" && slot.mobileId) {
    const identity: RoomInitialization = {
      code: slot.code, slotId: slot.id, generation: slot.generation, webId: slot.receiverId, mobileId: slot.mobileId,
    };
    if (await finishReservedRoom(env, identity, "paired")) {
      return json({ status: "paired", phrase: slot.phrase, attemptId: slot.receiverId, peerConfirmed: true });
    }
    return json({ error: "pairing_retry_pending" }, 503);
  }
  if (result === "unavailable") {
    return slot.expiresAt <= Date.now()
      ? json({ error: "expired" }, 410) : json({ error: "pair_limit_or_unavailable" }, 409);
  }
  return json({ status: "pending", phrase: slot.phrase, attemptId: slot.receiverId, peerConfirmed: false });
}

async function revokeReservedPair(request: Request, env: Env, slot: AdmissionSlot, webToken: string): Promise<Response> {
  const body = await request.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const useCookie = webToken && !bearerToken(request);
  const role = useCookie ? "web" : body['role'];
  if (role !== "web" && role !== "mobile") return json({ error: "unauthorized" }, 401);
  const token = useCookie ? webToken : typeof body['token'] === "string" ? body['token'] : "";
  if (!token || await hashToken(token) !== (role === "web" ? slot.tokenHash : slot.mobileHash)) {
    return json({ error: "unauthorized" }, 401);
  }
  if (role === "mobile") {
    const blocked = await rejectMobileRelease(env);
    if (blocked) return blocked;
  }
  const attemptId = body['attemptId'] ?? request.headers.get("x-qr-pair-attempt");
  if (attemptDoesNotMatch(env, attemptId, slot.receiverId)) return json({ error: "pair_attempt_changed" }, 409);
  if (!slot.mobileId || slot.webConfirmed !== 1 || slot.mobileConfirmed !== 1) return json({ error: "not_paired" }, 409);
  const identity: RoomInitialization = {
    code: slot.code, slotId: slot.id, generation: slot.generation, webId: slot.receiverId, mobileId: slot.mobileId,
  };
  if (await requestReservedRoomRevocation(env.DB, identity)) {
    if (await finishReservedRoom(env, identity, "revoked")) return json({ status: "revoked" });
  } else {
    // Paired settlement may have released the witness after this request read the slot.
    const response = await pairStub(env, slot.code).fetch("https://pair.internal/revoke-settled-reservation", jsonRequest({
      role, token, webId: identity.webId, mobileId: identity.mobileId,
    }));
    if (response.ok && response.headers.get(REVOKE_PERSISTED_HEADER) === "1") return json({ status: "revoked" });
  }
  return json({ error: "pairing_retry_pending" }, 503);
}

async function finishReservedRoom(env: Env, identity: RoomInitialization, status: "paired" | "revoked"): Promise<boolean> {
  try {
    const operation = status === "paired" ? "initialize-reserved-pair" : "revoke-reserved-room";
    const response = await pairStub(env, identity.code).fetch("https://pair.internal/" + operation, jsonRequest(identity));
    const receipt = response.ok ? await response.json<Partial<RoomInitialization & { status: string }>>() : null;
    if (receipt?.status !== status || receipt.code !== identity.code || receipt.slotId !== identity.slotId
        || receipt.generation !== identity.generation || receipt.webId !== identity.webId || receipt.mobileId !== identity.mobileId) {
      return false;
    }
    if (status === "revoked" && !await persistReservedRevocation(env.DB, identity)) return false;
    return await settleRoomInitialization(env.DB, identity, status);
  } catch {
    // Unknown outcomes preserve the exact witness for a later attempt.
    return false;
  }
}

async function reconcileReservedRooms(env: Env, eventTime: number): Promise<void> {
  const rooms = await claimRoomReconciliations(env.DB, eventTime);
  const results = await Promise.all(rooms.map(room => finishReservedRoom(env, room, room.revocationRequested === 1 ? "revoked" : "paired")));
  const pending = results.filter(resolved => !resolved).length;
  if (pending > 0) console.warn("Reserved pairings pending reconciliation", { pending });
}

async function createReservedWebPair(
  request: Request, env: Env, body: Record<string, unknown>, epoch: number, proof: VerifiedPairAdmissionProof, invitation?: string,
): Promise<Response> {
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const code = createPairCode();
      const observation = await pairStub(env, code).fetch("https://pair.internal/legacy-pair-storage");
      if (!observation.ok) return withCors(pairingCreationUnavailable(), request);
      const { state, admissionProtocol } = await observation.json<{ state: string; admissionProtocol?: string }>();
      // The pause-only room already reports storage state but cannot finish a reservation.
      if (admissionProtocol !== PAIR_ADMISSION_PROTOCOL) return withCors(pairingCreationUnavailable(), request);
      if (state !== "empty") continue;
      const receiverId = crypto.randomUUID();
      const token = createOpaqueToken();
      const phrase = createConfirmationPhrase();
      const expiresAt = Date.now() + PAIR_TTL_MS;
      const reserved = await reservePendingWebPair(env.DB, epoch, {
        code, receiverId, phrase, expiresAt, tokenHash: await hashToken(token),
        label: validateLabel(body['label'], "このブラウザ"),
      }, proof, invitation);
      if (reserved) return withPairCookie(json({ code, phrase, expiresAt, receiverId, attemptId: receiverId, token }), request, code);
    }
  } catch {
    return withCors(pairingCreationUnavailable(), request);
  }
  return withCors(pairingCreationUnavailable(), request);
}

function attemptDoesNotMatch(env: Env, attemptId: unknown, expected: string) {
  return (env.PAIR_REQUIRE_ATTEMPT_ID === "true" || (attemptId !== null && attemptId !== undefined))
    && attemptId !== expected;
}

function pairCollectionEnabled(env: Env) {
  return env.PAIR_COLLECTION_ENABLED === "true" && env.PAIR_REQUIRE_ATTEMPT_ID === "true"
    && env.PAIR_ADMISSION_PROTOTYPE === "true";
}

async function collectClosedPairs(env: Env, now: number) {
  const candidates = await retiredPairCandidates(env.DB, now - PAIR_COLLECTION_GRACE_MS, now);
  const results = await Promise.allSettled(candidates.results.map(async pair => {
    if (!await claimPairCollection(env.DB, pair, now, now + PAIR_COLLECTION_RETRY_MS)) return;
    const disposition = await pairStub(env, pair.code).fetch("https://pair.internal/retire-closed-pair", jsonRequest(pair));
    if (disposition.status === 409) return;
    if (disposition.status !== 204) throw new Error("pair_collection_unavailable");
    await collectRetiredPair(env.DB, pair, now + PAIR_RECEIPT_TTL_MS);
  }));
  if (results.some(result => result.status === "rejected")) throw new Error("pair_collection_incomplete");
}

function webSocketUnavailable() {
  return new Response(JSON.stringify({ error: "connection_unavailable" }), {
    status: 429, headers: { ...JSON_HEADERS, "retry-after": "15" },
  });
}

function pairStub(env: Env, code: string) { return env.PAIR_DO.get(env.PAIR_DO.idFromName(`pair:${code}`)); }

async function retiredPairResponse(env: Env, code: string, request: Request, webToken: string, revoke: Request | null) {
  const bearer = bearerToken(request);
  const body = revoke ? await revoke.json<Record<string, unknown>>().catch(() => null) : null;
  if (revoke && !body) return null;
  const role = body ? body['role'] : bearer ? request.headers.get("x-qr-role") : "web";
  const token = body ? body['token'] : bearer || webToken;
  const attemptId = body?.['attemptId'] ?? request.headers.get("x-qr-pair-attempt");
  if ((role !== "web" && role !== "mobile") || typeof token !== "string" || !token
      || (attemptId !== null && typeof attemptId !== "string")) return null;
  const retired = await retiredPairForCredential(env.DB, code, role, token, attemptId);
  if (!retired) return null;
  if (role === "mobile") {
    const blocked = await rejectMobileRelease(env);
    if (blocked) return blocked;
  }
  return revoke ? json({ status: "revoked" }) : revokedPairStatus(code, retired.attemptId, retired.receiverId);
}

function revokedPairStatus(code: string, attemptId?: string, receiverId?: string): Response {
  return json({ status: "revoked", code, attemptId, receiverId });
}
function bearerToken(request: Request) { return request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? ""; }
function json(data: unknown, status = 200) { return Response.json(data, { status, headers: JSON_HEADERS }); }
function jsonRequest(data: unknown) { return new Request("https://pair.internal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) }); }
function publicEvent(event: HandoffEvent) { const url = isSafeOpenUrl(event.data); return { id: event.id, data: event.data, host: url?.host ?? null, openUrl: url?.toString() ?? null, createdAt: event.createdAt, expiresAt: event.expiresAt }; }
function connectorProtocolToken(request: Request) { return request.headers.get("sec-websocket-protocol")?.split(",").map((value) => value.trim()).find((value) => value.startsWith(CONNECTOR_PROTOCOL_PREFIX))?.slice(CONNECTOR_PROTOCOL_PREFIX.length) ?? ""; }
function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  return origin === "https://qr.snkisk.com" || origin?.startsWith("http://localhost:") || origin?.startsWith("chrome-extension://")
    ? { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization, content-type, x-qr-role, x-qr-pair-attempt", "access-control-allow-methods": "GET, POST, OPTIONS", "vary": "Origin" }
    : {};
}
function withCors(response: Response, request: Request) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request))) headers.set(key, value);
  if (response.webSocket) return new Response(null, { status: response.status, statusText: response.statusText, headers, webSocket: response.webSocket });
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function withPairCookie(response: Response, request: Request, code: string) {
  if (!response.ok) return withCors(response, request);
  return response.json<{ token?: string }>().then((data) => {
    const headers = new Headers(JSON_HEADERS);
    for (const [key, value] of Object.entries(corsHeaders(request))) headers.set(key, value);
    const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
    if (data.token) headers.append("set-cookie", `qr_pair_${code}=${data.token}; HttpOnly${secure}; SameSite=Strict; Path=/api/v1/pairs/${code}; Max-Age=2592000`);
    const { token: _token, ...publicData } = data;
    return Response.json(publicData, { status: response.status, headers });
  });
}
function clearPairCookie(response: Response, request: Request, code: string) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request))) headers.set(key, value);
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  headers.append("set-cookie", `qr_pair_${code}=; HttpOnly${secure}; SameSite=Strict; Path=/api/v1/pairs/${code}; Max-Age=0`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function cookieValue(request: Request, name: string) { return request.headers.get("cookie")?.split(";").map((entry) => entry.trim()).find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1) ?? ""; }
