import { env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import receivers from "../migrations/0001_receivers_and_pairs.sql?raw";
import channels from "../migrations/0002_delivery_channels.sql?raw";
import admission from "../migrations/0003_pair_admission_slots.sql?raw";
import budgets from "../migrations/0004_pair_storage_budgets.sql?raw";
import socketLeases from "../migrations/0005_web_socket_leases.sql?raw";
import receipts from "../migrations/0007_retired_pair_receipts.sql?raw";
import { claimPairCollection, collectRetiredPair, expireRetiredPairReceipts, retiredPairCandidates } from "../src/pair-collection";

beforeAll(async () => {
  for (const migration of [receivers, channels, admission, socketLeases, receipts]) {
    const statements = migration.replace(/^--.*$/gm, "").split(";").map(sql => sql.trim()).filter(Boolean);
    await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));
  }
  await env.DB.batch(budgets.trim().split(/;\n\n/).map(sql => env.DB.prepare(sql.trim())));
});

beforeEach(async () => {
  await env.DB.exec([
    "DELETE FROM retired_pair_receipts;",
    "DELETE FROM web_socket_leases;",
    "DELETE FROM pair_admission_room_initializations;",
    "DELETE FROM pair_admission_slots;",
    "DELETE FROM connector_link_tokens;",
    "DELETE FROM receiver_delivery_channels;",
    "DELETE FROM receiver_connectors;",
    "DELETE FROM pairings;",
    "DELETE FROM receivers;",
  ].join("\n"));
});

async function retained() {
  const counts = await env.DB.prepare("SELECT resource, retained FROM pair_storage_budgets ORDER BY resource").all();
  return counts.results;
}

const retired = { code: "retired", webId: "retired-pc", mobileId: "phone", revokedAt: 2 };

it("recovers an exact revoked pair and its Web receiver without losing another link to the same phone", async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO receivers (id, token_hash, kind, label, created_at, revoked_at) VALUES ('retired-pc', 'pc-fixture', 'web', 'Old PC', 1, 2), ('live-pc', 'live-fixture', 'web', 'Current PC', 1, NULL), ('phone', 'phone-fixture', 'mobile', 'Phone', 1, NULL)"),
    env.DB.prepare("INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at, revoked_at) VALUES ('retired', 'retired-pc', 'phone', 1, 2), ('current', 'live-pc', 'phone', 1, NULL)"),
    env.DB.prepare("INSERT INTO connector_link_tokens (token_hash, receiver_id, pairing_id, extension_id, expires_at, created_at, used_at) VALUES ('used-token', 'retired-pc', 'retired', 'fixture', 30, 1, 2)"),
  ]);
  expect((await retiredPairCandidates(env.DB, 1, 20)).results).toEqual([]);
  expect((await retiredPairCandidates(env.DB, 2, 20)).results).toEqual([retired]);
  await env.DB.prepare("INSERT INTO web_socket_leases (id, code, receiver_id, source_key, retire_at) VALUES ('lease', 'retired', 'retired-pc', 'fixture-source', 50)").run();
  expect((await retiredPairCandidates(env.DB, 2, 20)).results).toEqual([]);
  await expect(collectRetiredPair(env.DB, retired, 100)).resolves.toBe(false);
  await env.DB.prepare("DELETE FROM web_socket_leases WHERE id = 'lease'").run();
  const claims = await Promise.all([
    claimPairCollection(env.DB, retired, 20, 25),
    claimPairCollection(env.DB, retired, 20, 25),
  ]);
  expect(claims.sort()).toEqual([false, true]);
  expect((await retiredPairCandidates(env.DB, 2, 24)).results).toEqual([]);
  expect((await retiredPairCandidates(env.DB, 2, 25)).results).toEqual([retired]);
  await expect(collectRetiredPair(env.DB, { ...retired, webId: "live-pc" }, 100)).resolves.toBe(false);
  expect(await retained()).toEqual([{ resource: "pairings", retained: 2 }, { resource: "receivers", retained: 3 }]);

  await expect(collectRetiredPair(env.DB, retired, 100)).resolves.toBe(true);
  await expect(collectRetiredPair(env.DB, retired, 100)).resolves.toBe(false);
  expect(await retained()).toEqual([{ resource: "pairings", retained: 1 }, { resource: "receivers", retained: 2 }]);
  expect((await env.DB.prepare("SELECT id FROM receivers ORDER BY id").all()).results).toEqual([{ id: "live-pc" }, { id: "phone" }]);
  expect((await env.DB.prepare("SELECT id FROM pairings").all()).results).toEqual([{ id: "current" }]);
  expect(await env.DB.prepare("SELECT web_id, mobile_id FROM retired_pair_receipts").first()).toEqual({ web_id: "retired-pc", mobile_id: "phone" });
  await expireRetiredPairReceipts(env.DB, 99);
  expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM retired_pair_receipts").first<number>("count")).toBe(1);
  await expireRetiredPairReceipts(env.DB, 100);
  expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM retired_pair_receipts").first<number>("count")).toBe(0);
});

it("does not reclaim a pair when durable initialization is still being reconciled", async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO receivers (id, token_hash, kind, label, created_at, revoked_at) VALUES ('retired-pc', 'pc-fixture', 'web', 'Old PC', 1, 2), ('phone', 'phone-fixture', 'mobile', 'Phone', 1, NULL)"),
    env.DB.prepare("INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at, revoked_at) VALUES ('retired', 'retired-pc', 'phone', 1, 2)"),
    env.DB.prepare("INSERT INTO pair_admission_slots (id) VALUES (1)"),
    env.DB.prepare("INSERT INTO pair_admission_room_initializations (code, slot_id, generation, web_id, mobile_id) VALUES ('retired', 1, 1, 'retired-pc', 'phone')"),
  ]);
  expect((await retiredPairCandidates(env.DB, 100, 100)).results).toEqual([]);
  await expect(collectRetiredPair(env.DB, retired, 200)).resolves.toBe(false);
  expect(await retained()).toEqual([{ resource: "pairings", retained: 1 }, { resource: "receivers", retained: 2 }]);
  expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM retired_pair_receipts").first<number>("count")).toBe(0);
});

it("does not report collection when the batch returns no result", async () => {
  const batch = vi.spyOn(env.DB, "batch").mockResolvedValueOnce([]);
  try {
    const pair = { code: "AB2CD3", webId: "browser", mobileId: "phone", revokedAt: 1000 };
    await expect(collectRetiredPair(env.DB, pair, 2000)).resolves.toBe(false);
    expect(batch).toHaveBeenCalledOnce();
  } finally {
    batch.mockRestore();
  }
});
