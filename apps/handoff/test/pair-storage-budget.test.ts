import { requiredValue } from "./required-value";
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import receiversMigration from "../migrations/0001_receivers_and_pairs.sql?raw";
import budgetsMigration from "../migrations/0004_pair_storage_budgets.sql?raw";
import { pairStorageAtCapacity } from "../src/pair-storage-budget";

function receiver(id: string, kind: "web" | "mobile") {
  return env.DB.prepare("INSERT OR IGNORE INTO receivers (id, token_hash, kind, label, created_at) VALUES (?, 'fixture', ?, 'Fixture', 1)")
    .bind(id, kind);
}

function link(id: string, web: string, mobile: string) {
  return env.DB.prepare("INSERT OR IGNORE INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at) VALUES (?, ?, ?, 1)")
    .bind(id, web, mobile);
}

async function retained(resource: "pairings" | "receivers") {
  return env.DB.prepare("SELECT retained FROM pair_storage_budgets WHERE resource = ?").bind(resource).first<number>("retained");
}

it("counts established records and keeps the last allocation atomic", async () => {
  await env.DB.exec(receiversMigration.replace(/\n\s*/g, " ").replace(/;\s*/g, ";\n").trim());
  await env.DB.batch([receiver("web-existing", "web"), receiver("mobile-existing", "mobile"), link("existing", "web-existing", "mobile-existing")]);

  const statements = budgetsMigration.trim().split(/;\n\n/).map(sql => sql.trim());
  await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));
  expect(await retained("pairings")).toBe(1);
  expect(await retained("receivers")).toBe(2);
  expect(await env.DB.prepare("SELECT SUM(enforced) AS total FROM pair_storage_budgets").first<number>("total")).toBe(0);
  await env.DB.exec("UPDATE pair_storage_budgets SET capacity = 2, enforced = 1 WHERE resource = 'pairings'");

  const enroll = (name: string) => env.DB.batch([receiver(name, "web"), link(name, name, "mobile-existing")]);
  const names = ["browser-a", "browser-b"];
  const results = await Promise.allSettled(names.map(enroll));
  const lost = results.findIndex(result => result.status === "rejected");
  expect(lost).toBeGreaterThanOrEqual(0);
  const refusal = requiredValue(results[lost]);
  expect(refusal.status === "rejected" && pairStorageAtCapacity(refusal.reason)).toBe(true);
  expect(requiredValue(results[1 - lost]).status).toBe("fulfilled");
  expect(await env.DB.prepare("SELECT id FROM receivers WHERE id = ?").bind(names[lost]).first()).toBeNull();
  expect(await retained("pairings")).toBe(2);
  expect(await retained("receivers")).toBe(3);

  await enroll(requiredValue(names[1 - lost]));
  expect(await retained("pairings")).toBe(2);
  expect(await retained("receivers")).toBe(3);
  await env.DB.exec("UPDATE pairings SET revoked_at = 2 WHERE id = 'existing'");
  expect(await retained("pairings")).toBe(2);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pairings WHERE id = 'existing'"),
    env.DB.prepare("DELETE FROM receivers WHERE id = 'web-existing'"),
  ]);
  await enroll(requiredValue(names[lost]));
  expect(await retained("pairings")).toBe(2);
  expect(await retained("receivers")).toBe(3);

  await env.DB.exec("UPDATE pair_storage_budgets SET capacity = 3, enforced = 1 WHERE resource = 'receivers'");
  await expect(receiver("another-device", "mobile").run()).rejects.toThrow("qr_pair_storage_capacity");
  expect(await retained("receivers")).toBe(3);
});
