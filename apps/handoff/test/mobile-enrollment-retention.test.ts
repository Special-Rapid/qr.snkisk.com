import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import receivers from "../migrations/0001_receivers_and_pairs.sql?raw";
import channels from "../migrations/0002_delivery_channels.sql?raw";
import admission from "../migrations/0003_pair_admission_slots.sql?raw";
import receipts from "../migrations/0007_retired_pair_receipts.sql?raw";
import mobileRetention from "../migrations/0008_idle_mobile_enrollments.sql?raw";
import { expireIdleMobileEnrollments } from "../src/mobile-enrollment-retention";

const day = 24 * 60 * 60_000;

async function applyMigrations(migrations: string[]) {
  for (const migration of migrations) {
    const statements = migration.replace(/^--.*$/gm, "").split(/;\s*\n(?=(?:ALTER|CREATE|INSERT|UPDATE|$))/).map(sql => sql.trim()).filter(Boolean);
    await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));
  }
}

async function mobileEnrollments() {
  return (await env.DB.prepare("SELECT id, unlinked_at AS unlinkedAt FROM receivers WHERE kind = 'mobile' ORDER BY id").all()).results;
}

it("waits for the post-distribution grace period and keeps linked and pending phones", async () => {
  await applyMigrations([receivers, channels, admission, receipts]);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO receivers (id, token_hash, kind, label, created_at) VALUES ('pc', 'pc-fixture', 'web', 'PC', 1), ('idle', 'idle-fixture', 'mobile', 'Idle', 1), ('live', 'live-fixture', 'mobile', 'Live', 1), ('pending', 'pending-fixture', 'mobile', 'Pending', 1)"),
    env.DB.prepare("INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at) VALUES ('linked', 'pc', 'live', 1)"),
    env.DB.prepare(`INSERT INTO pair_admission_slots
      (id, code, receiver_id, token_hash, phrase, label, expires_at, mobile_id, mobile_hash, mobile_label, mobile_existing)
      VALUES (1, 'fixture', 'reserved-pc', 'reservation', 'Fixture', 'PC', ?, 'pending', 'pending-fixture', 'Pending', 1)`).bind(100 * day),
  ]);
  await applyMigrations([mobileRetention]);
  const beforeActivation = [
    { id: "idle", unlinkedAt: 1 },
    { id: "live", unlinkedAt: null },
    { id: "pending", unlinkedAt: 1 },
  ];
  await expireIdleMobileEnrollments(env.DB, 60 * day);
  expect(await mobileEnrollments()).toEqual(beforeActivation);

  await expect(env.DB.prepare("UPDATE mobile_enrollment_retention SET enabled = 1, activated_at = ? WHERE singleton = 1")
    .bind(40 * day).run()).rejects.toThrow("CHECK constraint failed");
  await env.DB.prepare(`
    UPDATE mobile_enrollment_retention
    SET legacy_claims_closed = 1, legacy_drained_at = ?, enabled = 1, activated_at = ?
    WHERE singleton = 1
  `).bind(39 * day, 40 * day).run();
  await expireIdleMobileEnrollments(env.DB, 70 * day - 1);
  expect(await mobileEnrollments()).toEqual(beforeActivation);
  await expireIdleMobileEnrollments(env.DB, 70 * day);
  expect(await mobileEnrollments()).toEqual(beforeActivation.slice(1));

  await env.DB.prepare("UPDATE pairings SET revoked_at = ? WHERE id = 'linked'").bind(68 * day).run();
  await env.DB.prepare("DELETE FROM pairings WHERE id = 'linked'").run();
  await expireIdleMobileEnrollments(env.DB, 98 * day - 1);
  expect(await mobileEnrollments()).toEqual([{ id: "live", unlinkedAt: 68 * day }, { id: "pending", unlinkedAt: 1 }]);
  await env.DB.prepare("INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at) VALUES ('relinked', 'pc', 'live', ?)").bind(98 * day).run();
  await expireIdleMobileEnrollments(env.DB, 98 * day);
  expect(await mobileEnrollments()).toEqual(beforeActivation.slice(1));
});
