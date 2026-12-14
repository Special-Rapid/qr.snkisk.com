import assert from "node:assert/strict";
import test from "node:test";
import { code, eventId, value } from "../scripts/fixture-desktop.mts";
import { createPeer } from "../scripts/fixture-mobile.mts";

test("a synthetic mobile event becomes acknowledged only after the packaged desktop listener responds", async () => {
  const { handle, steps } = createPeer();
  const base = "/api/v1/pairs/" + code;
  const headers = new Headers({ authorization: "Bearer synthetic-mobile", "x-qr-role": "mobile", "x-qr-pair-attempt": "sample-attempt" });
  const send = (path: string, data: object = {}) => handle("POST", path, data, headers);
  const pair = { role: "mobile", token: "synthetic-mobile", attemptId: "sample-attempt" };
  const targets = { handoffs: [{ code, eventId }] };
  assert.equal((await send("/api/v1/pairs/ZZ9ZZZ9Z/claim")).status, 410);
  assert.equal((await send(base + "/claim", { label: "sample" })).status, 200);
  assert.equal((await handle("GET", base + "/status", {}, headers)).status, 200);
  assert.equal((await send(base + "/confirm", { ...pair, attemptId: "old" })).status, 409);
  assert.ok((await send(base + "/confirm", pair)).ok);
  assert.equal((await send("/api/v1/handoffs", { data: value })).status, 409);
  assert.ok((await handle("GET", base + "/status", {}, headers)).ok);
  assert.ok((await handle("GET", "/api/v1/mobile/devices", {}, headers)).ok);
  assert.equal((await send("/api/v1/handoffs", { data: "other" })).status, 400);
  assert.ok((await send("/api/v1/handoffs", { data: value })).ok);
  const path = "/api/v1/handoffs/status";
  assert.equal((await send(path, { handoffs: [{ code, eventId: "other" }] })).status, 400);
  for (const acknowledged of [0, 1]) {
    const result: unknown = await (await send(path, targets)).json();
    assert.deepEqual(result, {
      total: 1, acknowledged, pending: 1 - acknowledged, expired: 0,
      handoffs: [{ code, eventId, label: "Fixture PC", status: acknowledged ? "acknowledged" : "pending" }],
    });
  }
  assert.ok((await send(base + "/revoke", pair)).ok);
  const empty: unknown = await (await handle("GET", "/api/v1/mobile/devices", {}, headers)).json();
  assert.deepEqual(empty, { devices: [], deviceCount: 0 });
  assert.equal((await send("/api/v1/handoffs", { data: value })).status, 409);
  assert.deepEqual(steps, ["expired", "claimed", "status", "confirmed", "status", "paired", "device", "sent", "pending", "desktop-ack", "acknowledged", "revoked", "empty"]);
});
