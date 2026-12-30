import type { VerifiedPairAdmissionProof } from "./pair-admission-proof";

export type AdmissionState = { enabled: number; epoch: number };

export type PendingWebPair = {
  code: string;
  receiverId: string;
  tokenHash: string;
  phrase: string;
  label: string;
  expiresAt: number;
};

export async function readAdmissionState(db: D1Database): Promise<AdmissionState | null> {
  return db.prepare("SELECT enabled, epoch FROM pair_admission_state WHERE singleton = 1").first<AdmissionState>();
}

const noRoomInitialization = "NOT EXISTS (SELECT 1 FROM pair_admission_room_initializations i WHERE i.slot_id = s.id)";
const uncommittedSlot = `(s.web_confirmed = 0 OR s.mobile_confirmed = 0)
  AND NOT EXISTS (SELECT 1 FROM pairings p WHERE p.id = s.code)`;
const historicalCollision = `s.web_confirmed = 1 AND s.mobile_confirmed = 1
  AND EXISTS (SELECT 1 FROM pairings p WHERE p.id = s.code
    AND (p.web_receiver_id <> s.receiver_id OR p.mobile_receiver_id <> s.mobile_id))`;
const maxDiscardedReservationsPerSweep = 32;

export async function clearRetiredAdmissionSlots(db: D1Database, cutoff: number): Promise<void> {
  await db.prepare(`UPDATE pair_admission_slots
    SET code = NULL, receiver_id = NULL, token_hash = NULL, phrase = NULL, label = NULL, expires_at = NULL,
        mobile_id = NULL, mobile_hash = NULL, mobile_label = NULL, mobile_existing = 0,
        web_confirmed = 0, mobile_confirmed = 0, confirm_retry_at = 0
    WHERE id IN (
      SELECT s.id FROM pair_admission_slots s WHERE ${noRoomInitialization}
      AND ((s.expires_at <= ?1 AND ${uncommittedSlot}) OR (${historicalCollision}))
      ORDER BY s.expires_at, s.id LIMIT ?2
    )`).bind(cutoff, maxDiscardedReservationsPerSweep).run();
}

export async function reservePendingWebPair(
  db: D1Database, epoch: number, pair: PendingWebPair, proof: VerifiedPairAdmissionProof, invitation?: string,
): Promise<boolean> {
  const now = Date.now();
  const oldestProof = "FROM pair_admission_proofs ORDER BY expires_at, id LIMIT 1";
  const invitationValues = invitation === undefined ? [] : [invitation];
  const invitationAssignment = invitation === undefined ? "" : ", invitation_digest = ?11";
  const reservation = db.prepare(`
    UPDATE pair_admission_slots
    SET generation = generation + 1, code = ?1, receiver_id = ?2,
        token_hash = ?3, phrase = ?4, label = ?5, expires_at = ?6,
        mobile_id = NULL, mobile_hash = NULL, mobile_label = NULL, mobile_existing = 0,
        web_confirmed = 0, mobile_confirmed = 0, confirm_retry_at = 0${invitationAssignment}
    WHERE id = (
      SELECT COALESCE(
        (SELECT s.id FROM pair_admission_slots s
         WHERE s.code IS NULL AND ${noRoomInitialization}
         ORDER BY s.id LIMIT 1),
        (SELECT s.id FROM pair_admission_slots s
         WHERE s.code IS NOT NULL AND s.expires_at <= ?8
           AND ${uncommittedSlot} AND ${noRoomInitialization}
         ORDER BY s.expires_at, s.id LIMIT 1)
      )
    )
      AND EXISTS (
        SELECT 1 FROM pair_admission_state WHERE singleton = 1 AND enabled = 1 AND epoch = ?7
      )
      AND NOT EXISTS (SELECT 1 FROM pairings WHERE id = ?1)
      AND NOT EXISTS (SELECT 1 FROM retired_pair_receipts WHERE code = ?1)
      AND NOT EXISTS (SELECT 1 FROM pair_admission_slots WHERE code = ?1)
      AND ?9 > unixepoch('subsec') * 1000
      AND NOT EXISTS (SELECT 1 FROM pair_admission_proofs WHERE digest = ?10)
      AND (SELECT expires_at ${oldestProof}) <= unixepoch('subsec') * 1000
    RETURNING id
  `).bind(pair.code, pair.receiverId, pair.tokenHash, pair.phrase, pair.label, pair.expiresAt, epoch, now,
    proof.expiresAt, proof.digest, ...invitationValues);
  // A new browser identity and credential bind this exact reservation to the proof.
  // D1 compares proof expiry and replay-row expiry at the same clock instant.
  // The oldest row cannot change inside this transaction before it is consumed.
  // A slot allocated above is the only possible match for the fresh credentials.
  const consumeProof = db.prepare(`
    UPDATE pair_admission_proofs
    SET digest = ?10, expires_at = ?9
    WHERE id = (SELECT id ${oldestProof}) AND EXISTS (
      SELECT 1 FROM pair_admission_slots WHERE code = ?1 AND receiver_id = ?2 AND token_hash = ?3
    )
    RETURNING id
  `).bind(pair.code, pair.receiverId, pair.tokenHash, pair.phrase, pair.label, pair.expiresAt, epoch, now,
    proof.expiresAt, proof.digest);
  const [reserved, consumed] = await db.batch<{ id: number }>([reservation, consumeProof]);
  return reserved?.results.length === 1 && consumed?.results.length === 1;
}

export type AdmissionSlot = PendingWebPair & {
  id: number;
  generation: number;
  mobileId: string | null;
  mobileHash: string | null;
  mobileLabel: string | null;
  webConfirmed: number;
  mobileConfirmed: number;
  confirmRetryAt: number;
};

export type AdmissionSlotLookup = AdmissionSlot & { roomInitializationPending: number };

export function readAdmissionSlot(db: D1Database, code: string): Promise<AdmissionSlotLookup | null> {
  return db.prepare(`
    SELECT s.id, s.generation, s.code, s.receiver_id AS receiverId, s.token_hash AS tokenHash,
           s.phrase, s.label, s.expires_at AS expiresAt, s.mobile_id AS mobileId,
           s.mobile_hash AS mobileHash, s.mobile_label AS mobileLabel,
           s.web_confirmed AS webConfirmed, s.mobile_confirmed AS mobileConfirmed, s.confirm_retry_at AS confirmRetryAt,
           EXISTS (SELECT 1 FROM pair_admission_room_initializations i WHERE i.code = s.code
             AND i.slot_id = s.id AND i.generation = s.generation AND i.web_id = s.receiver_id
             AND i.mobile_id = s.mobile_id) AS roomInitializationPending
    FROM pair_admission_slots s WHERE s.code = ?
  `).bind(code).first<AdmissionSlotLookup>();
}

export async function claimAdmissionSlot(
  db: D1Database, slot: AdmissionSlot,
  mobile: { id: string; tokenHash: string; label: string; existing: boolean },
): Promise<boolean> {
  const claimed = await db.prepare(`
    UPDATE pair_admission_slots
    SET mobile_id = ?1, mobile_hash = ?2, mobile_label = ?3, mobile_existing = ?9
    WHERE id = ?4 AND generation = ?5 AND code = ?6 AND receiver_id = ?7
      AND mobile_id IS NULL AND expires_at > ?8
      AND (?9 = 0 OR EXISTS (
        SELECT 1 FROM receivers WHERE id = ?1 AND token_hash = ?2
          AND kind = 'mobile' AND revoked_at IS NULL
      ))
    RETURNING id
  `).bind(
    mobile.id, mobile.tokenHash, mobile.label, slot.id, slot.generation,
    slot.code, slot.receiverId, Date.now(), Number(mobile.existing),
  ).first();
  return claimed !== null;
}

export async function confirmAdmissionSlot(
  db: D1Database, slot: AdmissionSlot, role: "web" | "mobile", tokenHash: string,
  activePairLimit: number, retryDelayMs: number,
): Promise<"pending" | "prepared" | "unavailable"> {
  const now = Date.now();
  if (slot.confirmRetryAt > now) return "unavailable";
  const exactSlot = "s.id = ?1 AND s.generation = ?2 AND s.code = ?3 AND s.receiver_id = ?4";
  const bothConfirmed = `${exactSlot} AND s.web_confirmed = 1 AND s.mobile_confirmed = 1`;
  const exactPair = `EXISTS (
    SELECT 1 FROM pairings p WHERE p.id = s.code AND p.web_receiver_id = s.receiver_id
      AND p.mobile_receiver_id = s.mobile_id AND p.revoked_at IS NULL
  )`;
  const pairCanBeCreated = `s.mobile_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pairings p WHERE p.id = s.code)
    AND NOT EXISTS (
      SELECT 1 FROM pairings p JOIN receivers w ON w.id = p.web_receiver_id
      WHERE p.mobile_receiver_id = s.mobile_id AND p.revoked_at IS NULL AND w.revoked_at IS NULL
      LIMIT 1 OFFSET ?6
    )`;
  const validMobile = `m.id = s.mobile_id AND m.token_hash = s.mobile_hash
    AND m.kind = 'mobile' AND m.revoked_at IS NULL`;
  const validWeb = `w.id = s.receiver_id AND w.token_hash = s.token_hash
    AND w.kind = 'web' AND w.revoked_at IS NULL`;
  const applicableMobile = `((s.mobile_existing = 1 AND EXISTS (SELECT 1 FROM receivers m WHERE ${validMobile}))
    OR (s.mobile_existing = 0 AND NOT EXISTS (SELECT 1 FROM receivers m WHERE m.id = s.mobile_id AND NOT (${validMobile}))))`;
  const applicableWeb = `NOT EXISTS (
    SELECT 1 FROM receivers w WHERE w.id = s.receiver_id AND NOT (${validWeb})
  )`;
  const canPrepare = `${pairCanBeCreated} AND ${applicableWeb} AND ${applicableMobile}`;
  const allowNewPair = `${bothConfirmed} AND ${canPrepare}`;
  const identity = [slot.id, slot.generation, slot.code, slot.receiverId];
  const insertArgs = [...identity, now, activePairLimit - 1];
  const flag = role === "web" ? "web_confirmed" : "mobile_confirmed";
  const peerFlag = role === "web" ? "mobile_confirmed" : "web_confirmed";
  const digest = role === "web" ? "token_hash" : "mobile_hash";
  const results = await db.batch<{
    web_confirmed: number;
    mobile_confirmed: number;
    expires_at: number;
    prepared: number;
  }>([
    db.prepare(`UPDATE pair_admission_slots AS s SET ${flag} = 1, confirm_retry_at = 0
      WHERE ${exactSlot} AND s.expires_at > ?5 AND s.confirm_retry_at <= ?5 AND s.${digest} = ?7
        AND (s.${peerFlag} = 0 OR (${canPrepare}) OR ${exactPair})`)
      .bind(...insertArgs, tokenHash),
    db.prepare(`UPDATE pair_admission_slots AS s SET confirm_retry_at = ?7
      WHERE ${exactSlot} AND s.expires_at > ?5 AND s.confirm_retry_at <= ?5 AND s.${digest} = ?6
        AND s.${flag} = 0 AND s.${peerFlag} = 1`)
      .bind(...identity, now, tokenHash, now + retryDelayMs),
    db.prepare(`INSERT OR IGNORE INTO receivers (id, token_hash, kind, label, created_at)
      SELECT s.receiver_id, s.token_hash, 'web', s.label, ?5 FROM pair_admission_slots s
      WHERE ${allowNewPair}`).bind(...insertArgs),
    db.prepare(`INSERT OR IGNORE INTO receivers (id, token_hash, kind, label, created_at)
      SELECT s.mobile_id, s.mobile_hash, 'mobile', s.mobile_label, ?5
      FROM pair_admission_slots s JOIN receivers w ON ${validWeb}
      WHERE ${allowNewPair} AND s.mobile_existing = 0`).bind(...insertArgs),
    db.prepare(`INSERT OR IGNORE INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at)
      SELECT s.code, s.receiver_id, s.mobile_id, ?5 FROM pair_admission_slots s
      JOIN receivers w ON ${validWeb} JOIN receivers m ON ${validMobile}
      WHERE ${allowNewPair}`).bind(...insertArgs),
    db.prepare(`INSERT OR IGNORE INTO pair_admission_room_initializations (code, slot_id, generation, web_id, mobile_id)
      SELECT s.code, s.id, s.generation, s.receiver_id, s.mobile_id FROM pair_admission_slots s
      JOIN receivers w ON ${validWeb} JOIN receivers m ON ${validMobile}
      WHERE ${bothConfirmed} AND ${exactPair}`).bind(...identity),
    db.prepare(`SELECT s.web_confirmed, s.mobile_confirmed, s.expires_at, EXISTS (
      SELECT 1 FROM pair_admission_room_initializations i WHERE i.code = s.code
        AND i.slot_id = s.id AND i.generation = s.generation AND i.web_id = s.receiver_id
        AND i.mobile_id = s.mobile_id
    ) AS prepared FROM pair_admission_slots s WHERE ${exactSlot}`).bind(...identity),
  ]);
  const state = results[results.length - 1]?.results[0];
  if (state?.prepared === 1) return "prepared";
  if (state && state[flag] === 1 && Number(state.expires_at) > now && state[peerFlag] === 0) return "pending";
  return "unavailable";
}

export type RoomInitialization = {
  code: string;
  slotId: number;
  generation: number;
  webId: string;
  mobileId: string;
};

const maxRoomReconciliationsPerSweep = 8;
const roomReconciliationIntervalMs = 5 * 60 * 1000;
const roomWitnessIdentity = "i.code = ?1 AND i.slot_id = ?2 AND i.generation = ?3 AND i.web_id = ?4 AND i.mobile_id = ?5";

export async function claimRoomReconciliations(db: D1Database, eventTime: number) {
  const result = await db.prepare(`UPDATE pair_admission_room_initializations SET last_reconcile_at = ?1
    WHERE code IN (
      SELECT code FROM pair_admission_room_initializations
      WHERE last_reconcile_at IS NULL OR last_reconcile_at <= ?2
      ORDER BY last_reconcile_at, code LIMIT ?3
    ) RETURNING code, slot_id AS slotId, generation, web_id AS webId, mobile_id AS mobileId,
        revocation_requested AS revocationRequested`)
    .bind(eventTime, eventTime - roomReconciliationIntervalMs, maxRoomReconciliationsPerSweep)
    .all<RoomInitialization & { revocationRequested: number }>();
  return result.results;
}

export async function requestReservedRoomRevocation(db: D1Database, identity: RoomInitialization): Promise<boolean> {
  const requested = await db.prepare(`UPDATE pair_admission_room_initializations AS i SET revocation_requested = 1
    WHERE ${roomWitnessIdentity} RETURNING code`)
    .bind(identity.code, identity.slotId, identity.generation, identity.webId, identity.mobileId).first();
  return requested !== null;
}

export async function readRoomInitialization(
  db: D1Database, identity: RoomInitialization, revoking = false,
): Promise<AdmissionSlot | null> {
  return db.prepare(`
    SELECT s.id, s.generation, s.code, s.receiver_id AS receiverId, s.token_hash AS tokenHash,
           s.phrase, s.label, s.expires_at AS expiresAt, s.mobile_id AS mobileId,
           s.mobile_hash AS mobileHash, s.mobile_label AS mobileLabel,
           s.web_confirmed AS webConfirmed, s.mobile_confirmed AS mobileConfirmed, s.confirm_retry_at AS confirmRetryAt
    FROM pair_admission_room_initializations i
    JOIN pair_admission_slots s ON s.id = i.slot_id AND s.generation = i.generation
       AND s.code = i.code AND s.receiver_id = i.web_id AND s.mobile_id = i.mobile_id
    JOIN pairings p ON p.id = i.code AND p.web_receiver_id = i.web_id AND p.mobile_receiver_id = i.mobile_id
       AND (?6 = 1 OR p.revoked_at IS NULL)
    JOIN receivers w ON w.id = i.web_id AND w.token_hash = s.token_hash AND w.kind = 'web'
       AND (?6 = 1 OR w.revoked_at IS NULL)
    JOIN receivers m ON m.id = i.mobile_id AND m.token_hash = s.mobile_hash AND m.kind = 'mobile'
       AND (?6 = 1 OR m.revoked_at IS NULL)
    WHERE ${roomWitnessIdentity} AND i.revocation_requested = ?6
  `).bind(identity.code, identity.slotId, identity.generation, identity.webId, identity.mobileId, Number(revoking)).first<AdmissionSlot>();
}

export async function settleRoomInitialization(
  db: D1Database, identity: RoomInitialization, state: "paired" | "revoked" = "paired",
): Promise<boolean> {
  const args = [identity.code, identity.slotId, identity.generation, identity.webId, identity.mobileId];
  const expectedIntent = state === "revoked" ? 1 : 0;
  const exactWitness = `${roomWitnessIdentity} AND i.revocation_requested = ${expectedIntent}`;
  const exactPair = state === "paired" ? `SELECT 1 FROM pairings p
    JOIN receivers w ON w.id = p.web_receiver_id AND w.revoked_at IS NULL
    JOIN receivers m ON m.id = p.mobile_receiver_id AND m.revoked_at IS NULL
    WHERE p.id = ?1 AND p.web_receiver_id = ?4 AND p.mobile_receiver_id = ?5 AND p.revoked_at IS NULL`
    : `SELECT 1 FROM pairings p WHERE p.id = ?1 AND p.web_receiver_id = ?4
          AND p.mobile_receiver_id = ?5 AND p.revoked_at IS NOT NULL`;
  const result = await db.batch([
    db.prepare(`UPDATE pair_admission_slots
      SET code = NULL, receiver_id = NULL, token_hash = NULL, phrase = NULL, label = NULL, expires_at = NULL,
          mobile_id = NULL, mobile_hash = NULL, mobile_label = NULL, mobile_existing = 0,
          web_confirmed = 0, mobile_confirmed = 0, confirm_retry_at = 0
      WHERE id = ?2 AND generation = ?3 AND code = ?1 AND receiver_id = ?4 AND mobile_id = ?5
        AND EXISTS (SELECT 1 FROM pair_admission_room_initializations i WHERE ${exactWitness})
        AND EXISTS (${exactPair})`).bind(...args),
    db.prepare(`DELETE FROM pair_admission_room_initializations AS i WHERE ${exactWitness}
      AND EXISTS (SELECT 1 FROM pair_admission_slots s WHERE s.id = ?2 AND s.generation = ?3 AND s.code IS NULL)
      AND EXISTS (${exactPair})`).bind(...args),
  ]);
  return result[1]?.meta.changes === 1;
}

export async function persistReservedRevocation(db: D1Database, identity: RoomInitialization): Promise<boolean> {
  const args = [identity.code, identity.webId, identity.mobileId, Date.now()];
  const exactPair = "p.id = ?1 AND p.web_receiver_id = ?2 AND p.mobile_receiver_id = ?3";
  const revokedPair = `SELECT 1 FROM pairings p WHERE ${exactPair} AND p.revoked_at IS NOT NULL`;
  const results = await db.batch([
    db.prepare(`UPDATE pairings AS p SET revoked_at = ?4 WHERE ${exactPair} AND p.revoked_at IS NULL`).bind(...args),
    db.prepare(`UPDATE connector_link_tokens SET used_at = ?4
      WHERE pairing_id = ?1 AND receiver_id = ?2 AND used_at IS NULL AND EXISTS (${revokedPair})`).bind(...args),
    db.prepare(`UPDATE receiver_delivery_channels SET revoked_at = ?4
      WHERE receiver_id = ?2 AND revoked_at IS NULL AND EXISTS (${revokedPair})`).bind(...args),
    db.prepare(`UPDATE receiver_connectors SET revoked_at = ?4
      WHERE receiver_id = ?2 AND revoked_at IS NULL AND EXISTS (${revokedPair})`).bind(...args),
    db.prepare(`UPDATE receivers SET revoked_at = ?4
      WHERE id = ?2 AND revoked_at IS NULL AND EXISTS (${revokedPair})`).bind(...args),
    db.prepare(revokedPair).bind(...args.slice(0, 3)),
  ]);
  return results[results.length - 1]?.results.length === 1;
}
