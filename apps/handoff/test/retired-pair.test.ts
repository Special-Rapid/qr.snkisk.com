import { env, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import receiversMigration from "../migrations/0001_receivers_and_pairs.sql?raw";
import admissionMigration from "../migrations/0003_pair_admission_slots.sql?raw";
import receiptsMigration from "../migrations/0007_retired_pair_receipts.sql?raw";
import { hashToken } from "../src/protocol";

it("preserves a settled revocation response after the room has gone", async () => {
  for (const migration of [receiversMigration, admissionMigration, receiptsMigration]) {
    const statements = migration.replace(/^--.*$/gm, "").split(";").map(sql => sql.trim()).filter(Boolean);
    await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));
  }
  const code = "AB2CDE3F";
  const receiver = (id: string, kind: "web" | "mobile", tokenHash: string) => env.DB.prepare(
    "INSERT INTO receivers (id, token_hash, kind, label, created_at, revoked_at) VALUES (?, ?, ?, 'Fixture', 1, ?)",
  ).bind(id, tokenHash, kind, kind === "web" ? 2 : null);
  await env.DB.batch([
    receiver("old-web", "web", await hashToken("fixture-browser")),
    receiver("phone", "mobile", await hashToken("fixture-phone")),
    env.DB.prepare("INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at, revoked_at) VALUES (?, 'old-web', 'phone', 1, 2)").bind(code),
  ]);
  const status = (headers: HeadersInit) => SELF.fetch(`https://qr.test/api/v1/pairs/${code}`, { headers });
  const browser = await status({ cookie: `qr_pair_${code}=fixture-browser` });
  expect(browser.status).toBe(200);
  await expect(browser.json()).resolves.toEqual({ status: "revoked", code, attemptId: "old-web", receiverId: "old-web" });

  const mobile = { authorization: "Bearer fixture-phone", "x-qr-role": "mobile", "x-qr-pair-attempt": "old-web" };
  const phone = await status(mobile);
  expect(phone.status).toBe(200);
  await expect(phone.json()).resolves.toEqual({ status: "revoked", code, attemptId: "old-web", receiverId: "phone" });
  expect((await status({ ...mobile, "x-qr-pair-attempt": "unrelated-web" })).status).toBe(404);
  expect((await status({ ...mobile, authorization: "Bearer unrelated" })).status).toBe(404);
  expect((await status({})).status).toBe(404);

  const revoke = () => SELF.fetch(`https://qr.test/api/v1/pairs/${code}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `qr_pair_${code}=fixture-browser` },
    body: JSON.stringify({ attemptId: "old-web" }),
  });
  const alreadyRevoked = await revoke();
  await expect(alreadyRevoked.json()).resolves.toEqual({ status: "revoked" });
  expect(alreadyRevoked.headers.get("set-cookie")).toContain("Max-Age=0");

  await env.DB.batch([
    env.DB.prepare("INSERT INTO pair_admission_slots (id) VALUES (1)"),
    env.DB.prepare("INSERT INTO pair_admission_room_initializations (code, slot_id, generation, web_id, mobile_id) VALUES (?, 1, 1, 'old-web', 'phone')").bind(code),
  ]);
  expect((await status(mobile)).status).toBe(404);
  expect((await revoke()).headers.get("set-cookie")).toBeNull();
});
