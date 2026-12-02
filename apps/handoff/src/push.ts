import * as webpush from "web-push";

export type PushSubscriptionRecord = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

export type VapidConfig = {
  publicKey?: string;
  privateKey?: string;
  subject?: string;
};

export type PushResult = { sent: true } | { sent: false; expired?: boolean };
export type DeliveryChannel = PushSubscriptionRecord & { kind: "web_push" | "extension_push" };
type PushClient = Pick<typeof webpush, "sendNotification">;

export function approvedPushEndpoint(endpoint: string): boolean {
  if (endpoint.length > 4096) return false;
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return false;
  const { hostname, pathname } = url;
  return (hostname === "fcm.googleapis.com" && pathname.startsWith("/fcm/send/"))
    || (hostname === "updates.push.services.mozilla.com" && pathname.startsWith("/wpush/"))
    || hostname.endsWith(".push.apple.com")
    || hostname.endsWith(".notify.windows.com");
}

export function canSendPush(config: VapidConfig) {
  return Boolean(config.publicKey && config.privateKey && config.subject);
}

export function handoffDeliveryRoute(webSockets: { web: number; connector: number }) {
  if (webSockets.web > 0) return "web" as const;
  if (webSockets.connector > 0) return "connector" as const;
  return "push" as const;
}

export async function deliverHandoffPush(channels: DeliveryChannel[], send: (channel: DeliveryChannel) => Promise<PushResult>, revoke: (channel: DeliveryChannel) => Promise<void>) {
  for (const channel of channels) {
    const result = await send(channel);
    if (result.sent) return true;
    if (result.expired) await revoke(channel);
  }
  return false;
}

export function createHandoffPushSender(client: PushClient = webpush) {
  return async (subscription: PushSubscriptionRecord, config: VapidConfig, eventId: string, code: string, expiresAt?: number): Promise<PushResult> => {
    if (!approvedPushEndpoint(subscription.endpoint)) return { sent: false, expired: true };
    if (!canSendPush(config)) return { sent: false };
    try {
      await client.sendNotification(
        { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
        JSON.stringify({ type: "handoff", eventId, code, expiresAt }),
        {
          TTL: 60,
          urgency: "high",
          vapidDetails: { subject: config.subject!, publicKey: config.publicKey!, privateKey: config.privateKey! }
        }
      );
      return { sent: true };
    } catch (error) {
      const statusCode = typeof error === "object" && error !== null && "statusCode" in error ? (error as { statusCode?: unknown }).statusCode : undefined;
      return { sent: false, expired: statusCode === 404 || statusCode === 410 };
    }
  };
}

export const sendHandoffPush = createHandoffPushSender();
