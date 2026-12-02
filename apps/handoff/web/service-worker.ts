// 型はこのscriptが使うAPI面だけを表す。外部JSONの値は検証済みschemaにしない。
interface WorkerEvents {
  push: { data?: { json(): unknown } | null; waitUntil(promise: Promise<unknown>): void };
  sync: { tag: string; waitUntil(promise: Promise<unknown>): void };
  message: { data: unknown; waitUntil(promise: Promise<unknown>): void };
  activate: { waitUntil(promise: Promise<unknown>): void };
  notificationclick: { notification: { close(): void }; waitUntil(promise: Promise<unknown>): void };
}
interface WorkerScope {
  addEventListener<K extends keyof WorkerEvents>(type: K, listener: (event: WorkerEvents[K]) => void): void;
  location: { origin: string };
  registration: {
    showNotification(title: string, options: { body: string; tag: string; renotify: boolean; data: { inbox: string; code: string; eventId: string } }): Promise<void>;
    sync?: { register(tag: string): Promise<void> };
  };
  clients: Pick<Clients, "openWindow">;
}
// 未検証のpropertyへの既存アクセスだけを投影する。実行時のboxing/例外は保持する。
type PushFields = { eventId?: unknown; code?: unknown; expiresAt?: unknown } | null | undefined;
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

(self as unknown as WorkerScope).addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let data: PushFields = null;
    try { data = (event.data?.json() ?? null) as PushFields; } catch { data = null; }
    const eventId = typeof data?.eventId === "string" && data.eventId ? data.eventId : crypto.randomUUID();
    const code = typeof data?.code === "string" ? data.code : "";
    await (self as unknown as WorkerScope).registration.showNotification("QR Scan に届きました", {
      body: "新しい読み取り結果があります。",
      tag: `qr-scan-handoff:${eventId}`,
      renotify: false,
      data: { inbox: "/", code, eventId }
    });
    if (code && eventId) await queueAckWork(() => queueAndDrainAck(code, eventId, data?.expiresAt));
  })());
});

(self as unknown as WorkerScope).addEventListener("sync", (event) => {
  if (event.tag !== ACK_SYNC_TAG) return;
  event.waitUntil(queueAckWork(async () => {
    if (await drainAcks(await caches.open(ACK_CACHE))) {
      // Let the browser retry Sync. The queue independently enforces its own backoff.
      throw new Error("Handoff acknowledgements are pending");
    }
  }));
});

(self as unknown as WorkerScope).addEventListener("message", (event) => {
  if ((event.data as { type?: unknown } | null | undefined)?.type === "retry-handoff-acks") {
    event.waitUntil(queueAckWork(async () => drainAcks(await caches.open(ACK_CACHE))));
  }
});

(self as unknown as WorkerScope).addEventListener("activate", (event) => {
  event.waitUntil(queueAckWork(async () => drainAcks(await caches.open(ACK_CACHE))));
});

async function queueAndDrainAck(code: string, eventId: string, pushExpiry: unknown) {
  const cache = await caches.open(ACK_CACHE);
  const key = new Request(new URL(`/__qr-scan-ack/${encodeURIComponent(code)}/${encodeURIComponent(eventId)}`, (self as unknown as WorkerScope).location.origin));
  const now = Date.now();
  if (!await cache.match(key)) {
    const hasExpiry = typeof pushExpiry === "number" && Number.isFinite(pushExpiry);
    const expiresAt = hasExpiry ? Math.min(pushExpiry, now + ACK_MAX_AGE_MS) : now + LEGACY_ACK_MAX_AGE_MS;
    if (expiresAt > now) {
      await trimAckCache(cache, ACK_MAX_RECORDS - 1);
      await saveAck(cache, key, { code, eventId, expiresAt,
        attempts: hasExpiry ? 0 : ACK_MAX_ATTEMPTS - 1,
        nextAttemptAt: now });
    }
  }

  if (await drainAcks(cache)) {
    try { await (self as unknown as WorkerScope).registration.sync?.register(ACK_SYNC_TAG); }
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

async function readAck(cache: Cache, key: Request, now: number): Promise<AckRecord | null> {
  const saved: unknown = await cache.match(key).then((response) => response?.json()).catch(() => null);
  if (!saved || typeof saved !== "object") return null;
  const fields = saved as Partial<AckRecord>;
  if (typeof fields.code !== "string" || !fields.code || typeof fields.eventId !== "string" || !fields.eventId) return null;
  if (typeof fields.expiresAt === "number" && Number.isFinite(fields.expiresAt) &&
      typeof fields.attempts === "number" && Number.isInteger(fields.attempts) && fields.attempts >= 0 &&
      typeof fields.nextAttemptAt === "number" && Number.isFinite(fields.nextAttemptAt)) {
    return { code: fields.code, eventId: fields.eventId, expiresAt: fields.expiresAt,
      attempts: fields.attempts, nextAttemptAt: fields.nextAttemptAt };
  }

  if ("expiresAt" in fields || "attempts" in fields || "nextAttemptAt" in fields) return null;

  // Existing records contain only IDs. Preserve one attempt with a bounded queue lifetime.
  const legacy = { code: fields.code, eventId: fields.eventId, expiresAt: now + LEGACY_ACK_MAX_AGE_MS,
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

(self as unknown as WorkerScope).addEventListener("notificationclick", (event) => {
  event.notification.close();
  const worker = self as unknown as WorkerScope;
  event.waitUntil(worker.clients.openWindow(new URL("/", worker.location.origin).href));
});
