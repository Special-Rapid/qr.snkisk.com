import { toSafeHttpUrl } from "./safe-url.ts";
import type { AckMutation, ApiOptions, BackgroundChrome, BackgroundPushEvent, ConnectorProjection, EventProjection, LegacyJsonParser, LegacyUriEncoder, LengthProjection, MessageProjection, PayloadProjection, PendingAckInput, PendingAckWrite, ResponseProjection, ValidatedPendingAck } from "./background-contracts.d.ts";

// JSON/storageの属性投影は検証済み宣言ではない。既存property access/guard/coercionを保持する。
// pending ACKの配列castだけは、直前の既存typeof filterが各fieldを検査した結果を表す。
declare const chrome: BackgroundChrome;
declare const self: { addEventListener(type: "push", listener: (event: BackgroundPushEvent) => void): void };
declare const globalThis: { registration: { pushManager: Pick<PushManager, "getSubscription" | "subscribe"> } };

const CONNECTOR_KEY = "qr-scan-connector";
const PENDING_ACKS_KEY = "qr-scan-pending-acks";
const ACK_RETRY_ALARM = "qr-scan-ack-retry";
const API_ORIGIN = "https://qr.snkisk.com";
const PROTOCOL_PREFIX = "qr-scan.";
const RECONNECT_DELAYS_MS = [5_000, 10_000, 20_000];
let socket: WebSocket | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let connectorEpoch = 0;
let connecting = false;
let claimAttempt = 0;
let claimingConnector = false;
let storageOperation = Promise.resolve();
let retryingAckEpoch: number | null = null;

class ConnectionResponseError extends Error {
  readonly status: number;

  constructor(status: number, message: unknown) {
    super(String(message ?? "request_failed"));
    this.status = status;
  }
}

chrome.runtime.onStartup.addListener(() => { void retryPendingAcks(); void connect(); });
chrome.runtime.onInstalled.addListener(() => { void retryPendingAcks(); void connect(); });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ACK_RETRY_ALARM) void retryPendingAcks(); });
chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith("qr-scan-handoff:")) return;
  void openHandoff(id.slice("qr-scan-handoff:".length));
});
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message).then(sendResponse, (error) => sendResponse({ ok: false, error: messageFor(error) }));
  return true;
});
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (sender.origin !== API_ORIGIN || sender.frameId !== 0 || sender.id
    || (message as MessageProjection | null)?.type !== "connector.claim") return false;
  claimConnector(message as MessageProjection, true).then(
    () => sendResponse({ ok: true }),
    (error) => sendResponse({ ok: false, error: messageFor(error) })
  );
  return true;
});
if (typeof self !== "undefined") self.addEventListener("push", (event) => { event.waitUntil(handlePush(event)); });

async function handleMessage(message: unknown) {
  if ((message as MessageProjection | null | undefined)?.type === "connector.claim") return { ok: true, state: await claimConnector(message as MessageProjection) };
  if ((message as MessageProjection | null | undefined)?.type === "connector.get") return { ok: true, state: await state() };
  if ((message as MessageProjection | null | undefined)?.type === "connector.open-inbox") { await chrome.tabs.create({ url: `${API_ORIGIN}/` }); return { ok: true, state: await state() }; }
  throw new Error("request_failed");
}

async function claimConnector(message: MessageProjection, direct = false) {
  const token = typeof message.token === "string" ? message.token : "";
  const extensionId = typeof message.extensionId === "string" ? message.extensionId : "";
  if (!token || extensionId !== chrome.runtime.id || token.startsWith("runtime.") !== direct) throw new Error("link_expired");
  if (claimingConnector) throw new Error("request_failed");
  const attempt = ++claimAttempt;
  const { publicKey } = await api("/api/v1/vapid-public-key", { signal: AbortSignal.timeout(5_000) }) as ResponseProjection;
  let subscription = await globalThis.registration.pushManager.getSubscription();
  if (!subscription) subscription = await globalThis.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToUint8Array(publicKey) });
  if (claimingConnector || attempt !== claimAttempt) throw new Error("request_failed");
  claimingConnector = true;
  try {
    const { connector } = await api("/api/v1/connector-links/claim", { method: "POST", body: { token, extensionId, subscription: subscription.toJSON() } }) as ResponseProjection;
    await withStorage(async () => {
      // The server has consumed the link, so a storage failure requires a fresh link.
      try { await chrome.storage.local.set({ [CONNECTOR_KEY]: connector }); }
      catch { throw new Error("link_expired"); }
      clearSocket();
    });
  } finally {
    claimingConnector = false;
  }
  await connect();
  return state();
}

async function handlePush(event: BackgroundPushEvent) {
  let data: unknown = null;
  try { data = event.data?.json() ?? null; } catch { data = null; }
  if ((data as PayloadProjection | null | undefined)?.type !== "handoff") return;
  const { eventId, code, expiresAt } = data as PayloadProjection;
  if (typeof expiresAt === "number" && expiresAt <= Date.now()) return;
  const epoch = connectorEpoch;
  const connector = await withStorage(() => getConnector(epoch));
  await receiveHandoff(eventId, typeof code === "string" && code === connector?.code ? epoch : null);
  await connect();
}

async function connect() {
  if (connecting || socket || reconnectTimer !== null) return;
  const epoch = connectorEpoch;
  connecting = true;
  try {
    await connectOnce(epoch);
  } finally {
    if (epoch === connectorEpoch) connecting = false;
  }
}

async function connectOnce(epoch: number) {
  const connector = await withStorage(() => getConnector(epoch));
  if (!connector || epoch !== connectorEpoch) return;
  const health = await connectorHealth(connector);
  if (health === "revoked") return clearConnector(epoch);
  const connected = await withStorage(async () => {
    if (epoch !== connectorEpoch || health === "disabled") return false;
    if (health === "retry") {
      scheduleReconnect(epoch);
      return false;
    }
    openTransport(connector, epoch);
    return true;
  });
  if (connected) void retryPendingAcks();
}

function openTransport(connector: ConnectorProjection, epoch: number) {
  const protocol = API_ORIGIN.startsWith("https:") ? "wss:" : "ws:";
  const activeSocket = new WebSocket(`${protocol}//${new URL(API_ORIGIN).host}/api/v1/pairs/${(encodeURIComponent as LegacyUriEncoder)(connector.code)}/connector-ws?connector=${(encodeURIComponent as LegacyUriEncoder)(connector.id)}`, [`${PROTOCOL_PREFIX}${connector.token}`]);
  socket = activeSocket;
  activeSocket.addEventListener("open", () => {
    if (socket !== activeSocket) return;
    reconnectAttempts = 0;
    heartbeat = setInterval(() => activeSocket.readyState === WebSocket.OPEN && activeSocket.send("ping"), 20_000);
  });
  activeSocket.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (socket !== activeSocket) return;
    const data: unknown = (JSON.parse as LegacyJsonParser)(event.data);
    if ((data as PayloadProjection).type === "handoff") void receiveHandoff((data as PayloadProjection).eventId, epoch);
    if ((data as PayloadProjection).type === "revoked" || (data as PayloadProjection).type === "connector_disconnected") void clearConnector(epoch);
  });
  activeSocket.addEventListener("close", () => {
    if (socket !== activeSocket) return;
    closeTransport();
    scheduleReconnect(epoch);
  });
  activeSocket.addEventListener("error", () => activeSocket.close());
}

function scheduleReconnect(epoch: number) {
  const delay = RECONNECT_DELAYS_MS[reconnectAttempts];
  if (epoch !== connectorEpoch || reconnectTimer !== null || delay === undefined) return;
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    if (epoch !== connectorEpoch) return;
    reconnectTimer = null;
    void connect();
  }, delay);
}

async function connectorHealth(connector: ConnectorProjection): Promise<"active" | "revoked" | "disabled" | "retry"> {
  try {
    await api(`/api/v1/pairs/${(encodeURIComponent as LegacyUriEncoder)(connector.code)}/connector-health?connector=${(encodeURIComponent as LegacyUriEncoder)(connector.id)}`, {
      headers: { authorization: `Bearer ${connector.token}` }, signal: AbortSignal.timeout(5_000),
    });
    return "active";
  } catch (error) {
    if (error instanceof ConnectionResponseError) {
      if (isRevoked(error)) return "revoked";
      if (error.status === 403 && error.message === "connector_unavailable") return "disabled";
    }
    return "retry";
  }
}

function isRevoked(error: unknown) {
  return error instanceof ConnectionResponseError && (
    (error.status === 401 && error.message === "unauthorized")
    || (error.status === 404 && error.message === "not_found")
    || (error.status === 409 && error.message === "not_paired")
  );
}

async function notify(eventId: unknown) {
  const notificationId = typeof eventId === "string" && eventId ? `qr-scan-handoff:${eventId}` : `qr-scan-handoff:${crypto.randomUUID()}`;
  await chrome.notifications.create(notificationId, { type: "basic", title: "QR Scan に届きました", message: "新しい読み取り結果があります。", iconUrl: chrome.runtime.getURL("icon-128.png") });
}

async function receiveHandoff(eventId: unknown, epoch: number | null) {
  await notify(eventId);
  if (epoch !== null && epoch === connectorEpoch) await acknowledgeHandoff(eventId, epoch);
}

async function acknowledgeHandoff(eventId: unknown, epoch: number) {
  if (typeof eventId !== "string" || !eventId) return;
  const connector = await withStorage(() => getConnector(epoch));
  if (!connector || epoch !== connectorEpoch) return;
  try {
    await sendAck(connector, eventId);
    await mutatePendingAcks(records => epoch === connectorEpoch
      ? records.filter(item => !matchesAck(item, connector, eventId))
      : undefined);
  } catch (error) {
    if (isRevoked(error)) await clearConnector(epoch);
    else await queuePendingAck(connector, eventId, epoch);
  }
}

function sendAck(connector: ConnectorProjection, eventId: string) {
  return api(`/api/v1/pairs/${(encodeURIComponent as LegacyUriEncoder)(connector.code)}/ack?connector=${(encodeURIComponent as LegacyUriEncoder)(connector.id)}`, {
    method: "POST", headers: { authorization: `Bearer ${connector.token}` }, body: { eventId },
    signal: AbortSignal.timeout(5_000),
  });
}

function matchesAck(item: PendingAckWrite, connector: ConnectorProjection, eventId: string) {
  return item.connectorId === connector.id && item.code === connector.code && item.eventId === eventId;
}

async function queuePendingAck(connector: ConnectorProjection, eventId: string, epoch: number) {
  await mutatePendingAcks(records => {
    if (epoch !== connectorEpoch) return;
    if (!records.some(item => matchesAck(item, connector, eventId))) {
      records.push({ connectorId: connector.id, code: connector.code, eventId, expiresAt: Date.now() + 10 * 60 * 1000 });
    }
    chrome.alarms.create(ACK_RETRY_ALARM, { when: Date.now() + 30_000 });
    return records;
  });
}

async function retryPendingAcks() {
  const epoch = connectorEpoch;
  if (retryingAckEpoch === epoch) return;
  retryingAckEpoch = epoch;
  try {
    const { connector, records } = await withStorage(async () => ({
      connector: await getConnector(epoch),
      records: await pendingAcks(),
    }));
    if (epoch !== connectorEpoch) return;
    if (!connector) return await clearConnector(epoch);

    const delivered = new Set<string>();
    for (const item of records) {
      if (epoch !== connectorEpoch) return;
      if (!matchesAck(item, connector, item.eventId) || item.expiresAt <= Date.now()) continue;
      try {
        await sendAck(connector, item.eventId);
        delivered.add(item.eventId);
      } catch (error) {
        if (isRevoked(error)) return await clearConnector(epoch);
      }
    }
    await mutatePendingAcks(current => {
      if (epoch !== connectorEpoch) return;
      const now = Date.now();
      return current.filter(item => matchesAck(item, connector, item.eventId) && item.expiresAt > now && !delivered.has(item.eventId));
    }, true);
  } finally {
    if (retryingAckEpoch === epoch) retryingAckEpoch = null;
  }
}

async function openHandoff(eventId: unknown) {
  try {
    const destination = await handoffUrl(eventId);
    await chrome.tabs.create({ url: destination ?? `${API_ORIGIN}/` });
  } catch {
    await chrome.tabs.create({ url: `${API_ORIGIN}/` });
  }
}

async function handoffUrl(eventId: unknown) {
  if (typeof eventId !== "string" || !eventId) return null;
  const connector = await withStorage(() => getConnector());
  if (!connector) return null;
  const { events } = await api(`/api/v1/pairs/${(encodeURIComponent as LegacyUriEncoder)(connector.code)}/connector-events?connector=${(encodeURIComponent as LegacyUriEncoder)(connector.id)}&event=${encodeURIComponent(eventId)}`, { headers: { authorization: `Bearer ${connector.token}` } }) as ResponseProjection;
  const event = Array.isArray(events) ? events.find((item: EventProjection | null | undefined) => item?.id === eventId) : null;
  return safeHttpUrl(event?.data);
}

function safeHttpUrl(value: unknown) {
  return toSafeHttpUrl(value)?.toString() ?? null;
}

function withStorage<T>(operation: () => Promise<T>) {
  const run = storageOperation.then(operation);
  storageOperation = run.then(() => undefined, () => undefined);
  return run;
}

function clearConnector(expectedEpoch: number) {
  return withStorage(async () => {
    if (expectedEpoch !== connectorEpoch) return;
    clearSocket();
    await chrome.storage.local.remove([CONNECTOR_KEY, PENDING_ACKS_KEY]);
    await chrome.alarms.clear(ACK_RETRY_ALARM);
  });
}
function clearSocket() {
  connectorEpoch += 1;
  connecting = false;
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  reconnectAttempts = 0;
  closeTransport();
}
function closeTransport() { const active = socket; socket = null; if (heartbeat) clearInterval(heartbeat); heartbeat = null; active?.close(); }
async function getConnector(expectedEpoch = connectorEpoch) {
  if (expectedEpoch !== connectorEpoch) return null;
  const record = await chrome.storage.local.get(CONNECTOR_KEY);
  return (record[CONNECTOR_KEY] ?? null) as ConnectorProjection | null;
}
async function pendingAcks(): Promise<ValidatedPendingAck[]> {
  const value = (await chrome.storage.local.get(PENDING_ACKS_KEY))[PENDING_ACKS_KEY];
  return Array.isArray(value) ? value.filter((item: PendingAckInput | null | undefined) => item && typeof item.connectorId === "string" && typeof item.code === "string" && typeof item.eventId === "string" && typeof item.expiresAt === "number") as ValidatedPendingAck[] : [];
}
function mutatePendingAcks(mutation: AckMutation, reschedule = false) {
  return withStorage(async () => {
    const next = mutation(await pendingAcks());
    if (next === undefined) return;
    if (next === null) await chrome.storage.local.remove(PENDING_ACKS_KEY);
    else await chrome.storage.local.set({ [PENDING_ACKS_KEY]: next });
    if (reschedule) {
      if (next?.length) chrome.alarms.create(ACK_RETRY_ALARM, { when: Date.now() + 30_000 });
      else await chrome.alarms.clear(ACK_RETRY_ALARM);
    }
  });
}
async function state() { const connector = await withStorage(() => getConnector()); return { connector: connector ? { id: connector.id, code: connector.code } : null }; }
async function api(path: string, options: ApiOptions = {}): Promise<unknown> {
  const { body, ...request } = options;
  const response = await fetch(`${API_ORIGIN}${path}`, {
    ...request,
    headers: { "content-type": "application/json", ...request.headers },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) throw new ConnectionResponseError(response.status, (data as ResponseProjection).error);
  return data;
}
function base64UrlToUint8Array(value: unknown) { const padded = (value as string) + "=".repeat((4 - ((value as LengthProjection).length as number) % 4) % 4); const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(binary, (character) => character.charCodeAt(0)); }
function messageFor(error: unknown) { return error instanceof Error ? ({ link_expired: "Web側からもう一度接続してください。", push_unavailable: "通知の準備中です。" } as Partial<Record<string, unknown>>)[error.message] ?? "Chrome接続に失敗しました。" : "Chrome接続に失敗しました。"; }
