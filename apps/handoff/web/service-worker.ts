// 型はこのscriptが使うAPI面だけを表す。外部JSONの値は検証済みschemaにしない。
interface WorkerEvents {
  push: { data?: { json(): unknown } | null; waitUntil(promise: Promise<unknown>): void };
  sync: { tag: string; waitUntil(promise: Promise<unknown>): void };
  message: { data: unknown; waitUntil(promise: Promise<unknown>): void };
  activate: { waitUntil(promise: Promise<unknown>): void };
  notificationclick: { notification: { close(): void }; waitUntil(promise: Promise<unknown>): void };
}
// This classic script is the sole source of tsconfig.worker.json. Extend only its
// worker global, keeping the DOM window and other worker projects separate.
interface WorkerGlobalScope {
  addEventListener<K extends keyof WorkerEvents>(type: K, listener: (event: WorkerEvents[K]) => void): void;
  readonly registration: {
    showNotification(title: string, options: { body: string; tag: string; renotify: boolean; data: { inbox: string; code: string; eventId: string } }): Promise<void>;
    sync?: { register(tag: string): Promise<void> };
  };
  readonly clients: Pick<Clients, "openWindow">;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
type AckRecord = {
  eventId: string;
  code: string;
  expiresAt: number;
  attempts: number;
  nextAttemptAt: number;
};

const ACK_CACHE = "qr-scan-pending-acks-v1";
const ACK_SYNC_TAG = "qr-scan-handoff-ack";
const ACK_MAX_AGE_MS = 10 * 60_000;
const ACK_TIMEOUT_MS = 5_000;
const LEGACY_ACK_MAX_AGE_MS = 60_000;
const ACK_MAX_RECORDS = 64;
const ACK_MAX_ATTEMPTS = 5;
const ACK_DRAIN_LIMIT = 8;
let ackWork = Promise.resolve();

function queueAckWork<T>(work: () => Promise<T>): Promise<T> {
  const result = ackWork.then(work);
  ackWork = result.then(() => {}, () => {});
  return result;
}

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let data: Record<string, unknown> | null = null;
    try {
      const payload: unknown = event.data?.json();
      if (isRecord(payload)) data = payload;
    } catch { /* Malformed push data uses the existing generic notification. */ }
    const eventId = typeof data?.['eventId'] === "string" && data['eventId'] ? data['eventId'] : crypto.randomUUID();
    const code = typeof data?.['code'] === "string" ? data['code'] : "";
    await self.registration.showNotification("QR Scan に届きました", {
      body: "新しい読み取り結果があります。",
      tag: `qr-scan-handoff:${eventId}`,
      renotify: false,
      data: { inbox: "/", code, eventId }
    });
    if (code && code !== "PEER" && eventId) await queueAckWork(() => queueAndDrainAck(code, eventId, data?.['expiresAt']));
  })());
});

self.addEventListener("sync", (event) => {
  if (event.tag !== ACK_SYNC_TAG) return;
  event.waitUntil(queueAckWork(async () => {
    if (await drainAcks(await caches.open(ACK_CACHE))) {
      // Let the browser retry Sync. The queue independently enforces its own backoff.
      throw new Error("Handoff acknowledgements are pending");
    }
  }));
});

self.addEventListener("message", (event) => {
  if (isRecord(event.data) && event.data['type'] === "retry-handoff-acks") {
    event.waitUntil(queueAckWork(async () => drainAcks(await caches.open(ACK_CACHE))));
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(queueAckWork(async () => drainAcks(await caches.open(ACK_CACHE))));
});

async function queueAndDrainAck(code: string, eventId: string, pushExpiry: unknown) {
  const key = new Request(new URL(`/__qr-scan-ack/${encodeURIComponent(code)}/${encodeURIComponent(eventId)}`, self.location.origin));
  const now = Date.now();
  const hasExpiry = typeof pushExpiry === "number" && Number.isFinite(pushExpiry);
  const expiresAt = hasExpiry ? Math.min(pushExpiry, now + ACK_MAX_AGE_MS) : now + LEGACY_ACK_MAX_AGE_MS;
  const record = { code, eventId, expiresAt, attempts: hasExpiry ? 0 : ACK_MAX_ATTEMPTS - 1, nextAttemptAt: now };

  async function enqueue() {
    const cache = await caches.open(ACK_CACHE);
    if (!await cache.match(key) && expiresAt > Date.now()) {
      await trimAckCache(cache, ACK_MAX_RECORDS - 1);
      await saveAck(cache, key, record);
    }
    return cache;
  }

  // Retry storage once inside the queue. A rejected write may already have
  // committed, so look up the same key again before saving. Never replay a drain.
  const cache = await enqueue().catch(enqueue);
  if (await drainAcks(cache)) {
    try { await self.registration.sync?.register(ACK_SYNC_TAG); }
    catch { /* Opening the inbox also retries pending records. */ }
  }
}

async function saveAck(cache: Cache, key: Request, record: AckRecord) {
  await cache.put(key, new Response(JSON.stringify(record)));
}

async function trimAckCache(cache: Cache, limit: number) {
  const keys = await cache.keys();
  const obsolete = Math.max(0, keys.length - limit);
  for (const key of keys.slice(0, obsolete)) await cache.delete(key);
  return keys.slice(obsolete);
}

async function drainAcks(cache: Cache): Promise<boolean> {
  let pending = false;
  let attempts = 0;
  for (const key of await trimAckCache(cache, ACK_MAX_RECORDS)) {
    const now = Date.now();
    const record = await readAck(cache, key, now);
    // A cache or stream failure says nothing about the stored bytes.
    if (record === undefined) {
      pending = true;
      continue;
    }
    if (!record || record.expiresAt <= now || record.attempts >= ACK_MAX_ATTEMPTS) {
      await cache.delete(key);
      continue;
    }
    if (attempts >= ACK_DRAIN_LIMIT || record.nextAttemptAt > now) {
      pending = true;
      continue;
    }

    attempts += 1;
    record.attempts += 1;
    record.nextAttemptAt = now + 1_000 * 2 ** (record.attempts - 1);
    // Reserve the attempt before the network request so a worker restart cannot reset it.
    await saveAck(cache, key, record);
    const retryable = await deliverAck(record);
    if (!retryable || record.attempts >= ACK_MAX_ATTEMPTS ||
        Math.max(record.nextAttemptAt, Date.now()) >= record.expiresAt) {
      await cache.delete(key);
    } else {
      pending = true;
    }
  }
  return pending;
}

async function readAck(cache: Cache, key: Request, now: number): Promise<AckRecord | null | undefined> {
  let text: string;
  try {
    const response = await cache.match(key);
    if (!response) return null;
    text = await response.text();
  } catch {
    return undefined;
  }
  let saved: unknown;
  try { saved = JSON.parse(text); }
  catch { return null; }
  if (!isRecord(saved)) return null;
  const fields = saved;
  if (typeof fields['code'] !== "string" || !fields['code'] || typeof fields['eventId'] !== "string" || !fields['eventId']) return null;
  if (typeof fields['expiresAt'] === "number" && Number.isFinite(fields['expiresAt']) &&
      typeof fields['attempts'] === "number" && Number.isInteger(fields['attempts']) && fields['attempts'] >= 0 &&
      typeof fields['nextAttemptAt'] === "number" && Number.isFinite(fields['nextAttemptAt'])) {
    return { code: fields['code'], eventId: fields['eventId'], expiresAt: fields['expiresAt'],
      attempts: fields['attempts'], nextAttemptAt: fields['nextAttemptAt'] };
  }

  if ("expiresAt" in fields || "attempts" in fields || "nextAttemptAt" in fields) return null;

  // Existing records contain only IDs. Preserve one attempt with a bounded queue lifetime.
  const legacy = { code: fields['code'], eventId: fields['eventId'], expiresAt: now + LEGACY_ACK_MAX_AGE_MS,
    attempts: ACK_MAX_ATTEMPTS - 1, nextAttemptAt: now };
  await saveAck(cache, key, legacy);
  return legacy;
}

async function deliverAck(record: AckRecord): Promise<boolean> {
  const remaining = record.expiresAt - Date.now();
  if (remaining <= 0) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(ACK_TIMEOUT_MS, remaining));
  try {
    const response = await fetch(`/api/v1/pairs/${encodeURIComponent(record.code)}/ack`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: record.eventId }),
      signal: controller.signal
    });
    return !response.ok && (response.status === 429 || (response.status >= 500 && response.status <= 599));
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(new URL("/", self.location.origin).href));
});
