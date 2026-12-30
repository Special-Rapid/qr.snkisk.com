import { requiredValue } from "./required-value";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import receivers from "../migrations/0001_receivers_and_pairs.sql?raw";
import channels from "../migrations/0002_delivery_channels.sql?raw";
import admission from "../migrations/0003_pair_admission_slots.sql?raw";
import socketLeases from "../migrations/0005_web_socket_leases.sql?raw";
import receipts from "../migrations/0007_retired_pair_receipts.sql?raw";
import mobileRetention from "../migrations/0008_idle_mobile_enrollments.sql?raw";
import policies from "../migrations/0009_mobile_release_policy.sql?raw";
import { publishMobileReleasePolicy } from "../src/mobile-release-policy-store";
import { createOpaqueToken, hashToken } from "../src/protocol";
import * as pushTransport from "../src/push";

function request(path: string, headers: Record<string, string> = {}, body?: object) {
  return SELF.fetch(`https://qr.test/api/v1/${path}`, body === undefined ? { headers } : {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
}

it.skipIf(env.MOBILE_RELEASE_CONTROL_ENABLED !== "true")("pauses phone operations in reserved and legacy rooms while browser receivers can read", async () => {
  for (const schema of [receivers, channels, admission, socketLeases, receipts, mobileRetention]) {
    const statements = schema.replace(/^--.*$/gm, "").split(/;\s*\n(?=(?:ALTER|CREATE|INSERT|UPDATE|$))/)
      .map(sql => sql.trim()).filter(Boolean);
    await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));
  }
  await env.DB.batch(policies.trim().split(/;\n\n/).map(sql => env.DB.prepare(sql)));
  const mobileToken = createOpaqueToken();
  const webToken = createOpaqueToken();
  const expiresAt = Date.now() + 300_000;
  const web = { id: "release-web", tokenHash: await hashToken(webToken), label: "Browser", confirmed: true };
  const mobile = { id: "release-mobile", tokenHash: await hashToken(mobileToken), label: "Phone", confirmed: false };
  await env.DB.prepare("INSERT INTO receivers(id, token_hash, kind, label, created_at) VALUES (?, ?, 'mobile', ?, 1)")
    .bind(mobile.id, mobile.tokenHash, mobile.label).run();

  const legacy = "AB2CDE3F";
  const reserved = "GH2JKM3N";
  const retired = "JK2MNP3Q";
  await runInDurableObject(env.PAIR_DO.getByName(`pair:${legacy}`), async (_room, state) => {
    await state.storage.put("pair-session", { code: legacy, phrase: "fixture", expiresAt, status: "pending", web, mobile });
  });
  await env.DB.prepare(`
    INSERT INTO pair_admission_slots
      (id, generation, code, receiver_id, token_hash, phrase, label, expires_at, mobile_id, mobile_hash, mobile_label)
    VALUES (1, 1, ?, ?, ?, 'fixture', ?, ?, ?, ?, ?)
  `).bind(reserved, web.id, web.tokenHash, web.label, expiresAt, mobile.id, mobile.tokenHash, mobile.label).run();

  await env.DB.prepare(`
    INSERT INTO retired_pair_receipts (code, web_id, mobile_id, web_hash, mobile_hash, revoked_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `).bind(retired, web.id, mobile.id, web.tokenHash, mobile.tokenHash, expiresAt).run();

  const publish = (expectedRevision: number, mode: "normal" | "maintenance") => publishMobileReleasePolicy(env.DB, {
    expectedRevision, operationId: `fixture-${mode}`, actor: "operator", reason: "Exercise release controls", settings: { mode, expiresAt },
  }, Date.now());

  expect((await request("mobile/devices")).status).toBe(503);
  expect(await publish(0, "maintenance")).toEqual({ status: "committed", revision: 1 });
  const status = await request("mobile/release-policy");
  expect(status.headers.get("cache-control")).toBe("no-store");
  await expect(status.json()).resolves.toEqual({ status: "mobile_maintenance", revision: 1 });
  const bearer = { authorization: `Bearer ${mobileToken}` };
  const denied = [
    SELF.fetch("https://qr.test/api/v2/events",{headers:bearer}),
    SELF.fetch("https://qr.test/api/v2/handoffs",{method:"POST",headers:bearer,body:"{}"}),
    request(`pairs/${legacy}/peer-target`),
    request(`pairs/${legacy}/peer-handoffs`,{},{}),
    request("mobile/devices", bearer),
    request("mobile/label", bearer, { label: "Different" }),
    request("handoffs", bearer, { data: "https://example.test/" }),
    request("handoffs/status", bearer, { handoffs: [] }),
    request(`pairs/${retired}/status`, { ...bearer, "x-qr-role": "mobile" }),
    request(`pairs/${retired}/revoke`, {}, { role: "mobile", token: mobileToken, attemptId: web.id }),
    ...[legacy, reserved].flatMap(code => [
      request(`pairs/${code}/claim`, {}, {}),
      request(`pairs/${code}/status`, { ...bearer, "x-qr-role": "mobile" }),
      request(`pairs/${code}/confirm`, {}, { role: "mobile", token: mobileToken, attemptId: web.id }),
      request(`pairs/${code}/revoke`, {}, { role: "mobile", token: mobileToken, attemptId: web.id }),
    ]),
  ];
  for (const pending of denied) {
    const response = await pending;
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "mobile_maintenance", revision: 1 });
  }
  for (const code of [legacy, reserved]) {
    const browser = await request(`pairs/${code}/status`, { cookie: `qr_pair_${code}=${webToken}` });
    expect(browser.status).toBe(200);
    await expect(browser.json()).resolves.toMatchObject({ status: "pending", attemptId: web.id });
  }

  await expect((await request(`pairs/${retired}/status`, { cookie: `qr_pair_${retired}=${webToken}` })).json())
    .resolves.toMatchObject({ status: "revoked", attemptId: web.id, receiverId: web.id });

  expect(await publish(1, "normal")).toEqual({ status: "committed", revision: 2 });
  await expect((await request("mobile/devices", bearer)).json()).resolves.toEqual({ deviceCount: 0, devices: [] });
  await expect((await request(`pairs/${retired}/status`, { ...bearer, "x-qr-role": "mobile" })).json())
    .resolves.toMatchObject({ status: "revoked", attemptId: web.id, receiverId: mobile.id });
  for (const code of [legacy, reserved]) {
    const resumed = await request(`pairs/${code}/status`, { ...bearer, "x-qr-role": "mobile" });
    expect(resumed.status).toBe(200);
    await expect(resumed.json()).resolves.toMatchObject({ status: "pending", receiverId: mobile.id });
  }

  await env.DB.batch([
    env.DB.prepare("INSERT INTO receivers(id, token_hash, kind, label, created_at) VALUES (?, ?, 'web', ?, 1)")
      .bind(web.id, web.tokenHash, web.label),
    env.DB.prepare("INSERT INTO pairings(id, web_receiver_id, mobile_receiver_id, created_at) VALUES (?, ?, ?, 1)")
      .bind(legacy, web.id, mobile.id),
  ]);
  const stub = env.PAIR_DO.getByName(`pair:${legacy}`);
  await runInDurableObject(stub, async (_room, state) => {
    await state.storage.put("pair-session", { code: legacy, phrase: "fixture", expiresAt, status: "paired", web, mobile });
  });
  const cookie = { cookie: `qr_pair_${legacy}=${webToken}` };
  const upgrade = await request(`pairs/${legacy}/ws`, { ...cookie, Upgrade: "websocket" });
  expect(upgrade.status).toBe(101);
  const socket = upgrade.webSocket!;
  socket.accept();

  try {
    const normalDelivery = new Promise<unknown>(resolve => socket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data));
      if (message.type === "handoff") resolve(message);
    }));
    const first = await request("handoffs", bearer, { data: "https://example.test/before" });
    expect(first.status).toBe(202);
    await expect(normalDelivery).resolves.toMatchObject({ event: { data: "https://example.test/before" } });

    type DeliveryMethods = {
      canDeliverHandoff(revision: number | null): Promise<boolean>;
      broadcast(message: unknown, tag: string): boolean;
      dispatchHandoffPush(...args: unknown[]): Promise<void>;
    };
    const acceptedEvent = (data: string) => new Request("https://pair.internal/handoffs", {
      method: "POST",
      body: JSON.stringify({ senderId: mobile.id, data }),
    });
    const connectorId = "release-connector";
    const connectorToken = createOpaqueToken();
    await env.DB.prepare(`
      INSERT INTO receiver_connectors(id, receiver_id, token_hash, extension_id, label, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, 'Connector', 1, 1)
    `).bind(connectorId, web.id, await hashToken(connectorToken), env.APPROVED_CHROME_EXTENSION_ID).run();
    const connector = await request(`pairs/${legacy}/connector-ws?connector=${connectorId}`, {
      Upgrade: "websocket", "sec-websocket-protocol": `qr-scan.${connectorToken}`,
    });
    expect(connector.status).toBe(101);
    const connectorSocket = connector.webSocket!;
    connectorSocket.accept();
    const connectorDelivery = new Promise<unknown>(resolve => connectorSocket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data));
      if (message.type === "handoff") resolve(message);
    }));
    try {
      for (const target of ["reconnect", "connector", "push"]) {
        let reopened: WebSocket | null = null;
        const reconnect = { delivery: null as Promise<unknown> | null };
        if (target !== "reconnect") {
          const resumed = await request(`pairs/${legacy}/ws`, { ...cookie, Upgrade: "websocket" });
          expect(resumed.status).toBe(101);
          reopened = resumed.webSocket!;
          reopened.accept();
        }
        try {
          await runInDurableObject(stub, async (room, state) => {
            const delivery = room as unknown as DeliveryMethods;
            const original = delivery.canDeliverHandoff.bind(room);
            const gate = vi.spyOn(delivery, "canDeliverHandoff").mockImplementationOnce(async revision => {
              const connected = state.getWebSockets("web").filter(peer => peer.readyState === WebSocket.OPEN);
              expect(connected).toHaveLength(1);
              if (target === "connector") {
                vi.spyOn(requiredValue(connected[0]), "send").mockImplementationOnce(() => { throw new Error("fixture send failure"); });
              } else {
                requiredValue(connected[0]).close(1000, "fixture disconnect");
              }
              return original(revision);
            });
            if (target === "reconnect") {
              gate.mockImplementationOnce(async revision => {
                const pair = new WebSocketPair();
                state.acceptWebSocket(pair[1], ["web"]);
                pair[0].accept();
                reconnect.delivery = new Promise<unknown>(resolve => pair[0].addEventListener("message", event => {
                  const message = JSON.parse(String(event.data));
                  if (message.type === "handoff") resolve(message);
                }));
                return original(revision);
              });
            }
            if (target === "push") {
              gate.mockImplementationOnce(async revision => {
                const connected = state.getWebSockets("connector").filter(peer => peer.readyState === WebSocket.OPEN);
                expect(connected).toHaveLength(1);
                requiredValue(connected[0]).close(1000, "fixture disconnect");
                return original(revision);
              });
            }
            const push = vi.spyOn(delivery, "dispatchHandoffPush").mockResolvedValue(undefined);
            try {
              const accepted = await room.fetch(acceptedEvent(`https://example.test/${target}`));
              expect(accepted.status).toBe(201);
              expect(push).toHaveBeenCalledTimes(target === "push" ? 1 : 0);
            } finally {
              gate.mockRestore();
              push.mockRestore();
            }
          });
          if (target === "reconnect") {
            await expect(reconnect.delivery).resolves.toMatchObject({ event: { data: "https://example.test/reconnect" } });
          }
          if (target === "connector") await expect(connectorDelivery).resolves.toMatchObject({ type: "handoff", eventId: expect.any(String) });
        } finally {
          if (target === "reconnect") {
            await runInDurableObject(stub, async (_room, state) => {
              for (const peer of state.getWebSockets("web")) {
                if (peer.readyState === WebSocket.OPEN) peer.close(1000, "fixture complete");
              }
            });
          }
          reopened?.close();
        }
      }
    } finally {
      connectorSocket.close();
    }
    await runInDurableObject(stub, async room => {
      const delivery = room as unknown as DeliveryMethods;
      const original = delivery.canDeliverHandoff.bind(room);
      const gate = vi.spyOn(delivery, "canDeliverHandoff").mockImplementationOnce(async revision => {
        expect(revision).toBe(2);
        expect(await publishMobileReleasePolicy(env.DB, {
          expectedRevision: 2, operationId: "fixture-switch", actor: "operator", reason: "Pause during delivery",
          settings: { mode: "maintenance", expiresAt },
        }, Date.now())).toEqual({ status: "committed", revision: 3 });
        return original(revision);
      });
      const broadcast = vi.spyOn(delivery, "broadcast");
      const push = vi.spyOn(delivery, "dispatchHandoffPush");
      try {
        const accepted = await room.fetch(acceptedEvent("https://example.test/during"));
        expect(accepted.status).toBe(201);
        expect(gate).toHaveBeenCalledTimes(1);
        expect(broadcast).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
      } finally {
        gate.mockRestore();
        broadcast.mockRestore();
        push.mockRestore();
      }
    });

    const inbox = await request(`pairs/${legacy}/events`, cookie);
    expect(inbox.status).toBe(200);
    await expect(inbox.json()).resolves.toMatchObject({
      events: [
        { data: "https://example.test/before" },
        { data: "https://example.test/reconnect" },
        { data: "https://example.test/connector" },
        { data: "https://example.test/push" },
        { data: "https://example.test/during" },
      ],
    });

    const normalAgain = await publishMobileReleasePolicy(env.DB, {
      expectedRevision: 3, operationId: "fixture-resume", actor: "operator", reason: "Resume for Push",
      settings: { mode: "normal", expiresAt },
    }, Date.now());
    expect(normalAgain).toEqual({ status: "committed", revision: 4 });
    await env.DB.batch(["first", "second"].map((id, index) => env.DB.prepare(`
      INSERT INTO receiver_delivery_channels (id, receiver_id, kind, endpoint, p256dh, auth, created_at, updated_at)
      VALUES (?, ?, 'web_push', ?, 'fixture', 'fixture', 1, ?)
    `).bind(id, web.id, `https://fcm.googleapis.com/fcm/send/${id}`, 2 - index)));
    await runInDurableObject(stub, async room => {
      const delivery = room as unknown as DeliveryMethods;
      const send = vi.spyOn(pushTransport, "sendHandoffPush").mockImplementationOnce(async () => {
        const stopped = await publishMobileReleasePolicy(env.DB, {
          expectedRevision: 4, operationId: "fixture-push-stop", actor: "operator", reason: "Pause between Push sends",
          settings: { mode: "maintenance", expiresAt },
        }, Date.now());
        expect(stopped).toEqual({ status: "committed", revision: 5 });
        return { sent: false };
      });
      try {
        await delivery.dispatchHandoffPush(web.id, legacy, { id: "fixture-event", expiresAt }, 4);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[0].id).toBe("first");
      } finally {
        send.mockRestore();
      }
    });
  } finally {
    socket.close();
  }
});
