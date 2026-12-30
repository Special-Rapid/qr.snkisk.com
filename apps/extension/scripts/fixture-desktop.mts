import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import type { BackgroundPushEvent } from "../src/background-contracts.d.ts";

export const code = "AB2CDE3F";
export const value = "QR 228 synthetic note";
export const eventId = "fixture-228";
const connector = { code, id: "fixture-desktop", token: "local-only" };

// Exercise the actual packaged background listener without opening a socket,
// subscribing to Push, sending a system notification or calling the service.
export async function deliverToDesktop() {
  const script = await readFile(new URL("../dist/handoff-background.js", import.meta.url), "utf8");
  const notices: string[] = [];
  const acks: string[] = [];
  const queued: string[] = [];
  const stopped = { addListener() {} };
  const handlers = new Map<string, (event: BackgroundPushEvent) => void>();
  runInNewContext(script, {
    AbortSignal, Response,
    chrome: {
      runtime: { getURL: (p: string) => p, onStartup: stopped, onInstalled: stopped, onMessage: stopped, onMessageExternal: stopped },
      storage: { local: { async get() { return { "qr-scan-connector": connector }; }, async set() {}, async remove() {} } },
      notifications: { onClicked: stopped, async create(id: string) { notices.push(id); } },
      alarms: { onAlarm: stopped, create(id: string) { queued.push(id); }, async clear() {} },
    },
    self: { addEventListener(name: string, handle: (event: BackgroundPushEvent) => void) { handlers.set(name, handle); } },
    async fetch(input: string, init: { method: string; body: string }) {
      const target = new URL(input);
      const base = "/api/v1/pairs/" + code;
      if (target.pathname === base + "/connector-health") {
        return Response.json({ error: "connector_unavailable" }, { status: 403 });
      }
      assert.equal(target.pathname, base + "/ack");
      assert.equal(target.searchParams.get("connector"), connector.id);
      assert.equal(init.method, "POST");
      assert.equal(init.body, JSON.stringify({ eventId }));
      acks.push(eventId);
      return Response.json({ status: "acknowledged" });
    },
  });
  const push = handlers.get("push");
  assert.ok(push);
  const work: Promise<unknown>[] = [];
  push({
    data: { json: () => ({ type: "handoff", code, eventId, expiresAt: Date.now() + 60_000 }) },
    waitUntil: (promise) => work.push(promise),
  });
  assert.equal(work.length, 1);
  await Promise.all(work);
  assert.deepEqual(notices, ["qr-scan-handoff:" + eventId]);
  assert.deepEqual(acks, [eventId]);
  assert.deepEqual(queued, []);
  return acks[0];
}
