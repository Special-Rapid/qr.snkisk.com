import { createOpaqueToken, hashToken } from "./protocol";

const invitationLifetimeMs = 15 * 60 * 1000;
const invitationPattern = /^[A-Za-z0-9_-]{43}$/;

export async function readPairInvitationRequirement(db: D1Database): Promise<boolean> {
  const policy = await db.prepare("SELECT required FROM pair_invitation_policy WHERE singleton = 1").first<{ required: number }>();
  if (!policy || (policy.required !== 0 && policy.required !== 1)) {
    throw new Error("pair_invitation_policy_unavailable");
  }
  return policy.required === 1;
}

export function invitationDigest(value: unknown): Promise<string> | null {
  return typeof value === "string" && invitationPattern.test(value) ? hashToken(value) : null;
}

export async function isUsablePairInvitation(db: D1Database, digest: string): Promise<boolean> {
  const result = await db.prepare(`
    SELECT 1 FROM pair_invitation_slots WHERE digest = ?1 AND expires_at > unixepoch('subsec') * 1000
  `).bind(digest).first();
  return result !== null;
}

export async function issuePairInvitation(db: D1Database, operationId: string): Promise<{ invitation: string; expiresAt: number } | null> {
  const invitation = createOpaqueToken();
  const issued = await db.prepare(`
    UPDATE pair_invitation_slots
    SET digest = ?1, operation_id = ?2, expires_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) + ?3
    WHERE id = (
      SELECT id FROM pair_invitation_slots
      WHERE expires_at IS NULL OR expires_at <= unixepoch('subsec') * 1000
      ORDER BY operation_id IS ?2 DESC, id LIMIT 1
    ) AND NOT EXISTS (
      SELECT 1 FROM pair_invitation_slots WHERE operation_id = ?2 AND expires_at > unixepoch('subsec') * 1000
    )
    RETURNING expires_at AS expiresAt
  `).bind(await hashToken(invitation), operationId, invitationLifetimeMs).first<{ expiresAt: number }>();
  return issued ? { invitation, expiresAt: issued.expiresAt } : null;
}

export async function revokePairInvitation(db: D1Database, digest: string): Promise<void> {
  await db.prepare(`
    UPDATE pair_invitation_slots SET digest = NULL WHERE digest = ?1
  `).bind(digest).run();
}
