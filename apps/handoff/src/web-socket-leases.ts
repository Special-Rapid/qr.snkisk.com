import { isIP } from "node:net";

export const webSocketRoomLimit = 4;
export const webSocketLifetimeMs = 15 * 60_000;
const globalLimit = 512;
const sourceLimit = 24;
const retryRetirementMs = 60_000;

type LeaseOwner = { id: string; code: string; receiverId: string };
type Retirement = { id: string; code: string };

export function webSocketSource(address: string | null): string {
  if (!address || address.length > 64 || address.includes("%")) return "unknown";
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return "unknown";

  // WHATWG URL canonicalizes IPv6, including embedded IPv4 addresses.
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const [head, tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const parts = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (parts.slice(0, 5).every(part => part === "0") && parts[5] === "ffff") {
    return [...parts.slice(6).flatMap(part => {
      const word = Number.parseInt(part, 16);
      return [word >> 8, word & 255];
    })].join(".");
  }
  return `${parts.slice(0, 4).join(":")}::/64`;
}

export async function reserveWebSocket(
  db: D1Database, owner: LeaseOwner, tokenHash: string, sourceKey: string, now: number,
): Promise<boolean> {
  const result = await db.prepare(`INSERT INTO web_socket_leases (id, code, receiver_id, source_key, retire_at)
    SELECT ?1, ?2, ?3, ?4, ?5
    WHERE EXISTS (
      SELECT 1 FROM pairings p JOIN receivers r ON p.web_receiver_id = r.id
      WHERE p.id = ?2 AND p.revoked_at IS NULL
        AND r.id = ?3 AND r.kind = 'web' AND r.revoked_at IS NULL AND r.token_hash = ?6
    )
    AND NOT EXISTS (SELECT 1 FROM web_socket_leases LIMIT 1 OFFSET ?7)
    AND NOT EXISTS (SELECT 1 FROM web_socket_leases WHERE code = ?2 LIMIT 1 OFFSET ?8)
    AND NOT EXISTS (SELECT 1 FROM web_socket_leases WHERE receiver_id = ?3 LIMIT 1 OFFSET ?8)
    AND NOT EXISTS (SELECT 1 FROM web_socket_leases WHERE source_key = ?4 LIMIT 1 OFFSET ?9)`)
    .bind(owner.id, owner.code, owner.receiverId, sourceKey, now + webSocketLifetimeMs,
      tokenHash, globalLimit - 1, webSocketRoomLimit - 1, sourceLimit - 1).run();
  return result.meta.changes === 1;
}

export async function releaseWebSocket(db: D1Database, id: string, code: string): Promise<void> {
  await db.prepare("DELETE FROM web_socket_leases WHERE id = ? AND code = ?").bind(id, code).run();
}

export async function scheduleWebSocketRetirement(db: D1Database, id: string, code: string, now: number): Promise<void> {
  await db.prepare("UPDATE web_socket_leases SET retire_at = MIN(retire_at, ?) WHERE id = ? AND code = ?")
    .bind(now, id, code).run();
}

export async function claimWebSocketRetirements(db: D1Database, now: number): Promise<Retirement[]> {
  const result = await db.prepare(`UPDATE web_socket_leases SET retire_at = ?1
    WHERE id IN (SELECT id FROM web_socket_leases WHERE retire_at <= ?2 ORDER BY retire_at, id LIMIT 24)
    RETURNING id, code`).bind(now + retryRetirementMs, now).all<Retirement>();
  return result.results;
}
