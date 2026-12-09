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
export type DeliveryChannel = PushSubscriptionRecord & { kind: "web_push" | "extension_push"; updated_at: number };
type PushClient = Pick<typeof webpush, "generateRequestDetails">;

const PUSH_ATTEMPT_MS = 2_000;
export const PUSH_DELIVERY_MS = 6_000;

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

export async function deliverHandoffPush(
  channels: DeliveryChannel[],
  send: (channel: DeliveryChannel, deadline: number) => Promise<PushResult>,
  revoke: (channel: DeliveryChannel) => Promise<void>,
  deadline = Date.now() + PUSH_DELIVERY_MS
) {
  for (const channel of channels) {
    if (Date.now() >= deadline) break;
    const result = await send(channel, deadline);
    if (result.sent) return true;
    if (result.expired) await revoke(channel);
  }
  return false;
}

export function createHandoffPushSender(client: PushClient = webpush, fetchRequest: typeof fetch = fetch) {
  return async (
    subscription: PushSubscriptionRecord,
    config: VapidConfig,
    eventId: string,
    code: string,
    expiresAt?: number,
    deadline = Date.now() + PUSH_DELIVERY_MS
  ): Promise<PushResult> => {
    if (!approvedPushEndpoint(subscription.endpoint)) return { sent: false, expired: true };
    if (!canSendPush(config) || Date.now() >= deadline) return { sent: false };
    try {
      const details = client.generateRequestDetails(
        { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
        JSON.stringify({ type: "handoff", eventId, code, expiresAt }),
        {
          TTL: 60,
          urgency: "high",
          vapidDetails: { subject: config.subject!, publicKey: config.publicKey!, privateKey: config.privateKey! }
        }
      );
      const timeout = Math.min(PUSH_ATTEMPT_MS, deadline - Date.now());
      if (timeout <= 0) return { sent: false };
      const headers = new Headers();
      for (const [name, value] of Object.entries(details.headers)) {
        if (value !== undefined) headers.set(name, String(value));
      }
      const response = await fetchRequest(subscription.endpoint, {
        method: "POST",
        headers,
        body: details.body ? new Uint8Array(details.body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(timeout)
      });
      if (response.body) void response.body.cancel().catch(() => {});
      if (response.ok) return { sent: true };
      return { sent: false, expired: response.status === 404 || response.status === 410 };
    } catch {
      return { sent: false };
    }
  };
}

export const sendHandoffPush = createHandoffPushSender();
