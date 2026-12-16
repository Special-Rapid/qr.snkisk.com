const pageSize = 8;
const receiptCapacity = 2048;

export type RetiredPair = {
  code: string;
  webId: string;
  mobileId: string;
  revokedAt: number;
};

const identity = "p.id = ?1 AND p.web_receiver_id = ?2 AND p.mobile_receiver_id = ?3 AND p.revoked_at = ?4";
const recoverable = `
  NOT EXISTS (SELECT 1 FROM pair_admission_room_initializations init WHERE init.code = p.id)
  AND NOT EXISTS (SELECT 1 FROM pair_admission_slots s WHERE s.code = p.id)
  AND NOT EXISTS (SELECT 1 FROM web_socket_leases lease WHERE lease.code = p.id)
  AND NOT EXISTS (SELECT 1 FROM pairings linked
    WHERE linked.id <> p.id AND (linked.web_receiver_id = p.web_receiver_id OR linked.mobile_receiver_id = p.web_receiver_id))
  AND NOT EXISTS (SELECT 1 FROM connector_link_tokens t
    WHERE (t.receiver_id = p.web_receiver_id OR t.pairing_id = p.id)
      AND (t.used_at IS NULL OR t.receiver_id <> p.web_receiver_id OR t.pairing_id <> p.id))
  AND NOT EXISTS (SELECT 1 FROM receiver_delivery_channels ch
    WHERE ch.receiver_id = p.web_receiver_id AND ch.revoked_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM receiver_connectors c
    WHERE c.receiver_id = p.web_receiver_id AND c.revoked_at IS NULL)
`;

export async function retiredPairCandidates(db: D1Database, cutoff: number, now: number) {
  return db.prepare(`
    SELECT p.id AS code, p.web_receiver_id AS webId, p.mobile_receiver_id AS mobileId, p.revoked_at AS revokedAt
    FROM pairings p JOIN receivers w ON w.id = p.web_receiver_id
    WHERE p.revoked_at <= ? AND p.collection_retry_at <= ? AND w.kind = 'web' AND w.revoked_at IS NOT NULL
      AND ${recoverable}
    ORDER BY p.revoked_at, p.id LIMIT ?
  `).bind(cutoff, now, pageSize).all<RetiredPair>();
}

export async function collectRetiredPair(db: D1Database, pair: RetiredPair, expiresAt: number): Promise<boolean> {
  const values = [pair.code, pair.webId, pair.mobileId, pair.revokedAt] as const;
  const receipt = `EXISTS (
    SELECT 1 FROM retired_pair_receipts a
    WHERE a.code = ?1 AND a.web_id = ?2 AND a.mobile_id = ?3 AND a.revoked_at = ?4
  )`;
  const results = await db.batch([
    db.prepare(`
      INSERT INTO retired_pair_receipts (code, web_id, mobile_id, web_hash, mobile_hash, revoked_at, expires_at)
      SELECT p.id, w.id, m.id, w.token_hash, m.token_hash, p.revoked_at, ?5
      FROM pairings p JOIN receivers w ON w.id = p.web_receiver_id
      JOIN receivers m ON m.id = p.mobile_receiver_id
      WHERE ${identity} AND ${recoverable}
        AND w.kind = 'web' AND w.revoked_at IS NOT NULL AND m.kind = 'mobile'
        AND (SELECT COUNT(*) FROM retired_pair_receipts) < ?6
      ON CONFLICT (code) DO NOTHING
    `).bind(...values, expiresAt, receiptCapacity),
    db.prepare(`DELETE FROM connector_link_tokens WHERE pairing_id = ?1 AND receiver_id = ?2 AND ${receipt}`).bind(...values),
    db.prepare(`DELETE FROM receiver_delivery_channels WHERE receiver_id = ?2 AND ${receipt}`).bind(...values),
    db.prepare(`DELETE FROM receiver_connectors WHERE receiver_id = ?2 AND ${receipt}`).bind(...values),
    db.prepare(`DELETE FROM pairings AS p WHERE ${identity} AND ${receipt}`).bind(...values),
    db.prepare(`DELETE FROM receivers WHERE id = ?2 AND kind = 'web' AND revoked_at IS NOT NULL AND ${receipt}`).bind(...values),
  ]);
  return results[0]?.meta.changes === 1;
}

export async function claimPairCollection(db: D1Database, pair: RetiredPair, now: number, retryAt: number): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE pairings AS p SET collection_retry_at = ?6
    WHERE ${identity} AND collection_retry_at <= ?5
  `).bind(pair.code, pair.webId, pair.mobileId, pair.revokedAt, now, retryAt).run();
  return result.meta.changes === 1;
}

export async function expireRetiredPairReceipts(db: D1Database, now: number) {
  await db.prepare(`
    DELETE FROM retired_pair_receipts WHERE code IN (
      SELECT code FROM retired_pair_receipts WHERE expires_at <= ?
      ORDER BY expires_at, code LIMIT ?
    )
  `).bind(now, pageSize).run();
}
