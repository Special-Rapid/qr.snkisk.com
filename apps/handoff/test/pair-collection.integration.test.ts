import { createScheduledController, env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import receivers from "../migrations/0001_receivers_and_pairs.sql?raw";
import channels from "../migrations/0002_delivery_channels.sql?raw";
import admission from "../migrations/0003_pair_admission_slots.sql?raw";
import socketLeases from "../migrations/0005_web_socket_leases.sql?raw";
import receipts from "../migrations/0007_retired_pair_receipts.sql?raw";
import worker from "../src/index";
import { hashToken } from "../src/protocol";

it.skipIf(env.PAIR_COLLECTION_ENABLED !== "true")("collects only the closed generation and preserves its terminal response", async () => {
  for (const migration of [receivers, channels, admission, socketLeases, receipts]) {
    const statements = migration.replace(/^--.*$/gm, "").split(";").map(sql => sql.trim()).filter(Boolean);
    await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));
  }
  const code = "AB2CDE3F";
  const uncertainCode = "CD3FGH4J";
  const unavailableCode = "GH4JKL5M";
  const interruptedCode = "JP6QRT7V";
  const now = Date.now();
  const old = now - 31 * 24 * 60 * 60_000;
  const browserHash = await hashToken("fixture-browser");
  const phoneHash = await hashToken("fixture-phone");
  const browser = (id: string) => env.DB.prepare(
    "INSERT INTO receivers (id, token_hash, kind, label, created_at, revoked_at) VALUES (?, ?, 'web', 'PC', 1, ?)",
  ).bind(id, browserHash, old);
  const pairing = (pairCode: string, webId: string) => env.DB.prepare(
    "INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at, revoked_at) VALUES (?, ?, 'phone', 1, ?)",
  ).bind(pairCode, webId, old);
  await env.DB.batch([
    browser("old-web"),
    browser("uncertain-web"),
    browser("unavailable-web"),
    browser("interrupted-web"),
    env.DB.prepare("INSERT INTO receivers (id, token_hash, kind, label, created_at) VALUES ('phone', ?, 'mobile', 'Phone', 1)").bind(phoneHash),
    pairing(code, "old-web"),
    pairing(uncertainCode, "uncertain-web"),
    pairing(unavailableCode, "unavailable-web"),
    pairing(interruptedCode, "interrupted-web"),
  ]);

  async function initRoom(pairCode: string, webId: string, status: "paired" | "revoked") {
    const room = env.PAIR_DO.getByName(`pair:${pairCode}`);
    await runInDurableObject(room, async (_, state) => {
      await state.storage.put("pair-session", {
        code: pairCode, phrase: "Fixture", expiresAt: old, status,
        web: { id: webId, tokenHash: browserHash, label: "PC", confirmed: true },
        mobile: { id: "phone", tokenHash: phoneHash, label: "Phone", confirmed: true },
        revokePersisted: status === "revoked",
      });
    });
    return room;
  }

  const retiredRoom = await initRoom(code, "old-web", "revoked");
  const disputedRoom = await initRoom(uncertainCode, "uncertain-web", "paired");
  const interruptedRoom = await initRoom(interruptedCode, "interrupted-web", "revoked");
  await env.DB.prepare(`
    CREATE TRIGGER stop_collection_fixture BEFORE DELETE ON pairings
    WHEN OLD.id = 'JP6QRT7V'
    BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END
  `).run();
  const unavailableId = env.PAIR_DO.idFromName(`pair:${unavailableCode}`).toString();
  let unavailableCalls = 0;
  const namespace = new Proxy(env.PAIR_DO, {
    get(target, property) {
      if (property === "get") return (id: DurableObjectId) => {
        if (id.toString() !== unavailableId) return target.get(id);
        return { fetch: async () => {
          unavailableCalls += 1;
          throw new Error("fixture room unavailable");
        } };
      };
      const member: unknown = Reflect.get(target, property, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  const tick = () => worker.scheduled(createScheduledController({ scheduledTime: now }), { ...env, PAIR_DO: namespace });
  await expect(tick()).rejects.toThrow("pair_admission_housekeeping_incomplete");

  await runInDurableObject(retiredRoom, async (_, state) => {
    expect(await state.storage.get("pair-session")).toBeUndefined();
  });
  await runInDurableObject(disputedRoom, async (_, state) => {
    expect(await state.storage.get("pair-session")).toMatchObject({ status: "paired" });
  });
  await runInDurableObject(interruptedRoom, async (_, state) => {
    expect(await state.storage.get("pair-session")).toBeUndefined();
  });
  const retained = await env.DB.prepare("SELECT id, collection_retry_at AS retryAt FROM pairings ORDER BY id").all<{ id: string; retryAt: number }>();
  expect(retained.results.map(row => row.id)).toEqual([uncertainCode, unavailableCode, interruptedCode]);
  expect(retained.results.every(row => row.retryAt > now)).toBe(true);
  expect(await env.DB.prepare("SELECT id FROM receivers WHERE kind = 'mobile'").first()).toEqual({ id: "phone" });

  const status = await SELF.fetch(`https://qr.test/api/v1/pairs/${code}/status`, {
    headers: { cookie: `qr_pair_${code}=fixture-browser` },
  });
  expect(status.status).toBe(200);
  await expect(status.json()).resolves.toMatchObject({ status: "revoked", attemptId: "old-web" });
  await tick();
  expect(unavailableCalls).toBe(1);
  expect((await env.DB.prepare("SELECT code FROM retired_pair_receipts").all()).results).toEqual([{ code }]);

  await env.DB.prepare("DROP TRIGGER stop_collection_fixture").run();
  await worker.scheduled(createScheduledController({ scheduledTime: now + 16 * 60_000 }), env);
  expect((await env.DB.prepare("SELECT code FROM retired_pair_receipts ORDER BY code").all()).results)
    .toEqual([{ code }, { code: unavailableCode }, { code: interruptedCode }]);
});
