const mobileEnrollmentGraceMs = 30 * 24 * 60 * 60_000;
const expiryPageSize = 8;

export async function expireIdleMobileEnrollments(db: D1Database, now: number): Promise<void> {
  const cutoff = now - mobileEnrollmentGraceMs;
  await db.prepare(`
    DELETE FROM receivers WHERE id IN (
      SELECT r.id FROM receivers r
      WHERE r.kind = 'mobile' AND r.revoked_at IS NULL AND r.unlinked_at <= ?1
        AND EXISTS (SELECT 1 FROM mobile_enrollment_retention
          WHERE singleton = 1 AND enabled = 1 AND legacy_claims_closed = 1
            AND legacy_drained_at > 0 AND activated_at BETWEEN legacy_drained_at AND ?1)
        AND NOT EXISTS (SELECT 1 FROM pairings p WHERE p.mobile_receiver_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM pairings p WHERE p.web_receiver_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM pair_admission_slots s WHERE s.mobile_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM pair_admission_room_initializations i WHERE i.mobile_id = r.id OR i.web_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM retired_pair_receipts a WHERE a.mobile_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM connector_link_tokens t WHERE t.receiver_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM receiver_delivery_channels ch WHERE ch.receiver_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM receiver_connectors c WHERE c.receiver_id = r.id)
      ORDER BY r.unlinked_at, r.id LIMIT ?2
    )
  `).bind(cutoff, expiryPageSize).run();
}
