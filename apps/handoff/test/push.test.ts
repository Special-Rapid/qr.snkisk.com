import { describe, expect, it } from "vitest";
import * as webpush from "web-push";
import { createHandoffPushSender, deliverHandoffPush, handoffDeliveryRoute, type DeliveryChannel } from "../src/push";

const config = { publicKey: "public", privateKey: "private", subject: "mailto:qr@example.test" };
const extension: DeliveryChannel = { id: "extension", endpoint: "https://fcm.googleapis.com/fcm/send/extension", p256dh: "p256dh", auth: "auth", kind: "extension_push", updated_at: 1 };
const web: DeliveryChannel = { id: "web", endpoint: "https://fcm.googleapis.com/fcm/send/web", p256dh: "p256dh", auth: "auth", kind: "web_push", updated_at: 2 };

describe("handoff delivery", () => {
  it("routes a handoff to the web socket, then connector socket, before Push", () => {
    expect(handoffDeliveryRoute({ web: 1, connector: 1 })).toBe("web");
    expect(handoffDeliveryRoute({ web: 0, connector: 1 })).toBe("connector");
    expect(handoffDeliveryRoute({ web: 0, connector: 0 })).toBe("push");
  });

  it("sends the handoff expiry with high urgency and VAPID details", async () => {
    const calls: unknown[][] = [];
    const send = createHandoffPushSender({
      generateRequestDetails(...args: unknown[]) {
        calls.push(args);
        return { headers: { TTL: "60" }, body: Buffer.from("fixture") };
      }
    } as never, async (_request, init) => {
      expect(init).toMatchObject({ method: "POST", redirect: "manual", signal: expect.any(AbortSignal) });
      return new Response(null, { status: 201 });
    });
    await expect(send(extension, config, "event-1", "AB2CDE3F", 60_000)).resolves.toEqual({ sent: true });
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe(JSON.stringify({ type: "handoff", eventId: "event-1", code: "AB2CDE3F", expiresAt: 60_000 }));
    expect(calls[0][2]).toMatchObject({ TTL: 60, urgency: "high", vapidDetails: config });
  });

  it("sends the library's encrypted request without following redirects", async () => {
    const vapid = webpush.generateVAPIDKeys();
    const receiver = webpush.generateVAPIDKeys();
    const send = createHandoffPushSender(webpush, async (endpoint, init) => {
      expect(endpoint).toBe(extension.endpoint);
      expect(new Request(endpoint, init).redirect).toBe("manual");
      expect(new Headers(init?.headers).get("content-encoding")).toBe("aes128gcm");
      expect(init?.body).toBeInstanceOf(Uint8Array);
      return new Response(null, { status: 201 });
    });
    await expect(send({
      ...extension,
      p256dh: receiver.publicKey,
      auth: Buffer.alloc(16, 1).toString("base64url")
    }, { ...vapid, subject: config.subject }, "event-2", "AB2CDE3F")).resolves.toEqual({ sent: true });
  });

  it("rejects a redirect without expiring the Push subscription", async () => {
    const send = createHandoffPushSender({
      generateRequestDetails() { return { headers: {}, body: null }; }
    } as never, async () => Response.redirect("https://redirect-target.example.test/", 307));
    await expect(send(extension, config, "event-1", "AB2CDE3F"))
      .resolves.toEqual({ sent: false, expired: false });
  });

  it("marks an HTTP 410 Push subscription as expired", async () => {
    const send = createHandoffPushSender({
      generateRequestDetails() { return { headers: {}, body: null }; }
    } as never, async () => new Response(null, { status: 410 }));
    await expect(send(extension, config, "event-1", "AB2CDE3F")).resolves.toEqual({ sent: false, expired: true });
  });

  it("does not call a channel after the total deadline", async () => {
    const sends: string[] = [];
    const result = await deliverHandoffPush(
      [extension, web],
      async (channel) => { sends.push(channel.id); return { sent: false }; },
      async () => {},
      Date.now() - 1
    );
    expect(result).toBe(false);
    expect(sends).toEqual([]);
  });

  it("revokes an expired preferred subscription and falls back to the next channel", async () => {
    const sent: string[] = [];
    const revoked: string[] = [];
    const result = await deliverHandoffPush(
      [extension, web],
      async (channel) => {
        sent.push(channel.id);
        return channel.id === "extension" ? { sent: false, expired: true } : { sent: true };
      },
      async (channel) => { revoked.push(channel.id); }
    );
    expect(result).toBe(true);
    expect(sent).toEqual(["extension", "web"]);
    expect(revoked).toEqual(["extension"]);
  });
});
