import { hashToken } from "./protocol";

export async function retiredPairForCredential(
  db: D1Database,
  code: string,
  role: "web" | "mobile",
  token: string,
  attemptId: string | null,
): Promise<{ attemptId: string; receiverId: string } | null> {
  if (!token) return null;
  return db.prepare(`
    SELECT p.web_receiver_id AS attemptId, r.id AS receiverId
    FROM pairings p
    JOIN receivers r ON r.id = CASE WHEN ?2 = 'web' THEN p.web_receiver_id ELSE p.mobile_receiver_id END
    WHERE p.id = ?1 AND p.revoked_at IS NOT NULL
      AND r.kind = ?2 AND r.token_hash = ?3
      AND (?4 IS NULL OR p.web_receiver_id = ?4)
      AND NOT EXISTS (SELECT 1 FROM pair_admission_room_initializations init WHERE init.code = p.id)
  `).bind(code, role, await hashToken(token), attemptId).first();
}
