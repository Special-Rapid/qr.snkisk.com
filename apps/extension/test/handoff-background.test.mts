import assert from "node:assert/strict";
import test from "node:test";
import { absent, withFixtureGlobals } from "./fixture-globals.mts";

// 外部Response/worker/Chromeの完全実装ではなく、この固定テストの代替環境を表す。
interface ConnectorFixture { id: string; token: string; code: string }
interface AckFixture { connectorId: string; code: string; eventId: string; expiresAt: number }
interface StoredFixtures {
  [key: string]: unknown;
  "qr-scan-connector"?: ConnectorFixture;
  "qr-scan-pending-acks"?: AckFixture[];
}
interface HttpFixture { ok: boolean; status: number; json(): Promise<unknown> }
interface ResponseFixture { ok?: boolean; error?: unknown; state?: { connector?: { id: string; code: string } } }
interface PushFixture {
  data: { json(): { type: string; eventId: string } };
  waitUntil(promise: Promise<unknown>): void;
}
interface WorkerFixture { addEventListener(type: string, listener: (event: PushFixture) => void): void }
type ChromeEnvironment = ReturnType<typeof createChrome> & {
  fetch?: (url?: unknown) => Promise<HttpFixture | undefined>;
  registration?: {
    pushManager: {
      getSubscription(): Promise<{ toJSON(): object } | null>;
      subscribe?(options: { userVisibleOnly: boolean }): Promise<{ toJSON(): object }>;
    };
  };
  WebSocket?: new (url: string, protocols: string[]) => object;
};

function event<Args extends unknown[] = []>() {
  const listeners: ((...args: Args) => void)[] = [];
  return { addListener(listener: (...args: Args) => void) { listeners.push(listener); }, emit(...args: Args) { for (const listener of listeners) listener(...args); } };
}

function createChrome() {
  const values: StoredFixtures = {};
  const notifications: { id: string; options: unknown }[] = [];
  const tabs: { url: string }[] = [];
  const alarms: { name?: string; options?: unknown; clear?: string }[] = [];
  const messageEvent = event<[unknown, Record<string, never>, (response: ResponseFixture) => void]>();
  return {
    values, notifications, tabs, alarms, messageEvent,
    chrome: {
      runtime: { id: "abcdefghijklmnopabcdefghijklmnop", onInstalled: event(), onStartup: event(), onMessage: messageEvent, onMessageExternal: event(), getURL: (path: string) => `chrome-extension://test/${path}` },
      alarms: { onAlarm: event<[unknown]>(), create(name: string, options: unknown) { alarms.push({ name, options }); }, async clear(name: string) { alarms.push({ clear: name }); return true; } },
      storage: { local: { async get(key: string) { return { [key]: values[key] }; }, async set(next: Record<string, unknown>) { Object.assign(values, next); }, async remove(keys: string | string[]) { for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key]; } } },
      notifications: { onClicked: event<[string]>(), async create(id: string, options: unknown) { const existing = notifications.findIndex((notification) => notification.id === id); if (existing >= 0) notifications[existing] = { id, options }; else notifications.push({ id, options }); } },
      tabs: { async create(tab: { url: string }) { tabs.push(tab); } }
    }
  };
}

function reply(status: number, body: unknown): HttpFixture { return { ok: status >= 200 && status < 300, status, async json() { return body; } }; }

async function withBackground(environment: ChromeEnvironment, suffix: string, run: () => Promise<void>, workerScope?: WorkerFixture) {
  const { chrome, fetch, registration, WebSocket } = environment;
  await withFixtureGlobals({
    chrome, fetch, self: workerScope ?? absent,
    ...(registration && { registration }),
    ...(WebSocket && { WebSocket })
  }, async () => {
    await import(new URL(`../src/handoff-background.mts?background-test=${suffix}`, import.meta.url).href);
    await run();
  });
}

async function send(environment: ChromeEnvironment, message: unknown) { return new Promise<ResponseFixture>((resolve) => environment.messageEvent.emit(message, {}, resolve)); }

test("restores all worker globals when the background module fails to load", async () => {
  const keys = ["chrome", "fetch", "self", "registration", "WebSocket"];
  const snapshot = () => keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  const before = snapshot();
  const failure = new Error("worker registration failed");
  const environment: ChromeEnvironment = createChrome();
  environment.registration = { pushManager: { async getSubscription() { return null; } } };
  environment.WebSocket = class {};
  environment.chrome.runtime.onStartup.addListener = () => { throw failure; };
  await assert.rejects(withBackground(environment, "failed-import", async () => {
    assert.fail("unexpected worker startup");
  }, { addEventListener() {} }), error => error === failure);
  assert.deepEqual(snapshot(), before);
});

test("claims a one-time website link as a private connector and opens a received explicit or scheme-less web URL from its notification", async () => {
  const environment: ChromeEnvironment = createChrome();
  const replies = [reply(200, { publicKey: "AQID" }), reply(201, { connector: { id: "connector-1", token: "connector-secret", code: "AB2CDE3F" } }), reply(200, { status: "active" }), reply(200, { events: [{ id: "event-1", data: "example.com/from-phone" }] })];
  environment.fetch = async () => replies.shift();
  let subscriptionOptions: { userVisibleOnly: boolean } | undefined;
  environment.registration = { pushManager: { async getSubscription() { return null; }, async subscribe(options: { userVisibleOnly: boolean }) { subscriptionOptions = options; return { toJSON() { return { endpoint: "https://push.example.test/connector", keys: { p256dh: "key", auth: "auth" } }; } }; } } };
  environment.WebSocket = class { static OPEN = 1; readyState = 1; constructor() {} addEventListener() {} send() {} close() {} };
  await withBackground(environment, "connector", async () => {
    const response = await send(environment, { type: "connector.claim", token: "one-time", extensionId: environment.chrome.runtime.id });
    assert.equal(response.ok, true);
    assert.deepEqual(response.state?.connector, { id: "connector-1", code: "AB2CDE3F" });
    assert.equal(environment.values["qr-scan-connector"]?.token, "connector-secret");
    assert.equal(subscriptionOptions?.userVisibleOnly, true);

    environment.chrome.notifications.onClicked.emit("qr-scan-handoff:event-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(environment.tabs[0]?.url, "https://example.com/from-phone");
  });
});

test("opens the web inbox for text, script URLs, or a missing event", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "connector-secret", code: "AB2CDE3F" };
  const replies = [
    reply(200, { events: [{ id: "event-text", data: "ただの文字列" }] }),
    reply(200, { events: [{ id: "event-script", data: "javascript:alert(1)" }] }),
    reply(200, { events: [] })
  ];
  environment.fetch = async () => replies.shift();
  await withBackground(environment, "safe-fallback", async () => {
    for (const id of ["event-text", "event-script", "event-missing"]) {
      environment.chrome.notifications.onClicked.emit(`qr-scan-handoff:${id}`);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.deepEqual(environment.tabs.map((tab) => tab.url), ["https://qr.snkisk.com/", "https://qr.snkisk.com/", "https://qr.snkisk.com/"]);
  });
});

test("removes a revoked stored connector before opening another socket", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "expired-secret", code: "AB2CDE3F" };
  environment.fetch = async () => reply(401, { error: "unauthorized" });
  let socketAttempts = 0;
  environment.WebSocket = class {
    static OPEN = 1;
    constructor() { socketAttempts += 1; }
    addEventListener() {}
  };
  await withBackground(environment, "revoked", async () => {
    environment.chrome.runtime.onStartup.emit();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(environment.values["qr-scan-connector"], undefined);
    assert.equal(socketAttempts, 0);
  });
});

test("deduplicates a redelivered extension Push by event id", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "connector-secret", code: "AB2CDE3F" };
  const requests: string[] = [];
  environment.fetch = async (url) => { requests.push(String(url)); return reply(200, { status: "acknowledged" }); };
  const push = event<[PushFixture]>();
  const workerScope = { addEventListener(type: string, listener: (event: PushFixture) => void) { if (type === "push") push.addListener(listener); } };
  environment.WebSocket = class { static OPEN = 1; readyState = 1; addEventListener() {} send() {} close() {} };
  await withBackground(environment, "push-dedupe", async () => {
    const deliver = async () => {
      let completed: Promise<unknown> | undefined;
      push.emit({ data: { json() { return { type: "handoff", eventId: "event-1", code: "AB2CDE3F" }; } }, waitUntil(promise: Promise<unknown>) { completed = promise; } });
      await completed;
    };
    await deliver();
    await deliver();

    assert.equal(environment.notifications.length, 1);
    assert.equal(environment.notifications[0]?.id, "qr-scan-handoff:event-1");
    assert.equal(requests.filter((url) => url.includes("/ack?connector=connector-1")).length, 2);
  }, workerScope);
});

test("clears persisted ACK retry work when the connector is revoked", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "revoked-secret", code: "AB2CDE3F" };
  environment.values["qr-scan-pending-acks"] = [{ connectorId: "connector-1", code: "AB2CDE3F", eventId: "event-1", expiresAt: Date.now() + 60_000 }];
  environment.fetch = async () => reply(401, { error: "unauthorized" });
  await withBackground(environment, "clear-revoked-ack", async () => {
    environment.chrome.runtime.onStartup.emit();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(environment.values["qr-scan-connector"], undefined);
    assert.equal(environment.values["qr-scan-pending-acks"], undefined);
    assert.ok(environment.alarms.some((alarm) => alarm.clear === "qr-scan-ack-retry"));
  });
});

test("clears the connector immediately when the first ACK is rejected", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "revoked-secret", code: "AB2CDE3F" };
  environment.fetch = async () => reply(401, { error: "unauthorized" });
  const push = event<[PushFixture]>();
  const workerScope = { addEventListener(type: string, listener: (event: PushFixture) => void) { if (type === "push") push.addListener(listener); } };
  await withBackground(environment, "first-ack-revoked", async () => {
    let completed: Promise<unknown> | undefined;
    push.emit({ data: { json() { return { type: "handoff", eventId: "event-1", code: "AB2CDE3F" }; } }, waitUntil(promise: Promise<unknown>) { completed = promise; } });
    await completed;
    assert.equal(environment.values["qr-scan-connector"], undefined);
    assert.equal(environment.values["qr-scan-pending-acks"], undefined);
    assert.ok(environment.alarms.some((alarm) => alarm.clear === "qr-scan-ack-retry"));
  }, workerScope);
});

test("retains every concurrently failed ACK for retry", async (context) => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "retry-secret", code: "AB2CDE3F" };
  environment.fetch = async () => reply(503, { error: "request_failed" });
  const push = event<[PushFixture]>();
  const workerScope = { addEventListener(type: string, listener: (event: PushFixture) => void) { if (type === "push") push.addListener(listener); } };
  await withBackground(environment, "concurrent-ack-queue", async () => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const completions: Promise<unknown>[] = [];
      for (const eventId of ["event-1", "event-2"]) {
        push.emit({ data: { json() { return { type: "handoff", eventId, code: "AB2CDE3F" }; } }, waitUntil(promise: Promise<unknown>) { completions.push(promise); } });
      }
      await Promise.all(completions);
      assert.deepEqual(environment.values["qr-scan-pending-acks"]?.map((item) => item.eventId).sort(), ["event-1", "event-2"]);
    } finally {
      context.mock.timers.reset();
    }
  }, workerScope);
});

test("does not recreate retry state when a concurrent ACK revokes the connector", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "revoked-secret", code: "AB2CDE3F" };
  let resolveSecondAck!: (response: HttpFixture) => void;
  let calls = 0;
  environment.fetch = async () => {
    calls += 1;
    if (calls === 1) return reply(401, { error: "unauthorized" });
    return new Promise<HttpFixture>((resolve) => { resolveSecondAck = resolve; });
  };
  const push = event<[PushFixture]>();
  const workerScope = { addEventListener(type: string, listener: (event: PushFixture) => void) { if (type === "push") push.addListener(listener); } };
  await withBackground(environment, "concurrent-revoked-ack", async () => {
    const completions: Promise<unknown>[] = [];
    for (const eventId of ["event-1", "event-2"]) {
      push.emit({ data: { json() { return { type: "handoff", eventId, code: "AB2CDE3F" }; } }, waitUntil(promise: Promise<unknown>) { completions.push(promise); } });
    }
    for (let attempt = 0; attempt < 20 && (calls < 2 || environment.values["qr-scan-connector"] !== undefined); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.equal(calls, 2);
    assert.equal(environment.values["qr-scan-connector"], undefined);
    resolveSecondAck(reply(503, { error: "request_failed" }));
    await Promise.all(completions);

    assert.equal(environment.values["qr-scan-pending-acks"], undefined);
    assert.ok(environment.alarms.some((alarm) => alarm.clear === "qr-scan-ack-retry"));
  }, workerScope);
});

test("does not recreate an empty retry key when a concurrent ACK succeeds after revocation", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "revoked-secret", code: "AB2CDE3F" };
  let resolveSecondAck!: (response: HttpFixture) => void;
  let calls = 0;
  environment.fetch = async () => {
    calls += 1;
    if (calls === 1) return reply(401, { error: "unauthorized" });
    return new Promise<HttpFixture>((resolve) => { resolveSecondAck = resolve; });
  };
  const push = event<[PushFixture]>();
  const workerScope = { addEventListener(type: string, listener: (event: PushFixture) => void) { if (type === "push") push.addListener(listener); } };
  await withBackground(environment, "concurrent-revoked-success", async () => {
    const completions: Promise<unknown>[] = [];
    for (const eventId of ["event-1", "event-2"]) {
      push.emit({ data: { json() { return { type: "handoff", eventId, code: "AB2CDE3F" }; } }, waitUntil(promise: Promise<unknown>) { completions.push(promise); } });
    }
    for (let attempt = 0; attempt < 20 && (calls < 2 || environment.values["qr-scan-connector"] !== undefined); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.equal(calls, 2);
    assert.equal(environment.values["qr-scan-connector"], undefined);
    resolveSecondAck(reply(200, { status: "acknowledged" }));
    await Promise.all(completions);

    assert.equal(environment.values["qr-scan-pending-acks"], undefined);
    assert.ok(environment.alarms.some((alarm) => alarm.clear === "qr-scan-ack-retry"));
  }, workerScope);
});

test("resumes the connector after a transient health failure and bounds retries in one outage", async (context) => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "connector-secret", code: "AB2CDE3F" };
  const replies = [200, 503, 200, 503, 503, 503];
  let healthRequests = 0;
  const sockets: TestSocket[] = [];
  class TestSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); sockets.push(this); }
    send() {}
    close() { this.dispatchEvent(new Event("close")); }
  }
  environment.fetch = async (url) => {
    assert.match(String(url), /connector-health/);
    healthRequests += 1;
    const status = replies.shift();
    assert.ok(status !== undefined, "a bounded outage must not keep polling");
    return reply(status, status === 200 ? { status: "active" } : { error: "unauthorized" });
  };

  environment.WebSocket = TestSocket;
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  await withBackground(environment, "health-retry", async () => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      environment.chrome.runtime.onStartup.emit();
      environment.chrome.runtime.onInstalled.emit();
      await settle();
      assert.equal(healthRequests, 1);
      assert.equal(sockets.length, 1);
      assert.ok(sockets[0]);
      sockets[0].dispatchEvent(new Event("open"));
      sockets[0].close();

      context.mock.timers.tick(5000);
      await settle();
      assert.equal(healthRequests, 2);
      assert.equal(sockets.length, 1);
      assert.equal(environment.values["qr-scan-connector"]?.id, "connector-1");

      context.mock.timers.tick(10000);
      await settle();
      assert.equal(healthRequests, 3);
      assert.equal(sockets.length, 2);
      assert.ok(sockets[1]);
      sockets[1].dispatchEvent(new Event("open"));
      sockets[1].close();
      for (const delay of [5000, 10000, 20000]) {
        context.mock.timers.tick(delay);
        await settle();
      }
      context.mock.timers.tick(60000);
      await settle();
      assert.equal(healthRequests, 6);
      assert.equal(sockets.length, 2);
      assert.equal(environment.values["qr-scan-connector"]?.id, "connector-1");
    } finally {
      context.mock.timers.reset();
    }
  });
});

test("does not reschedule a disabled connector or discard its stored link", async (context) => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "connector-1", token: "connector-secret", code: "AB2CDE3F" };
  let healthRequests = 0;
  environment.fetch = async () => {
    healthRequests += 1;
    return reply(403, { error: "connector_unavailable" });
  };
  await withBackground(environment, "disabled-no-retry", async () => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      environment.chrome.runtime.onStartup.emit();
      await new Promise<void>(resolve => setImmediate(resolve));
      context.mock.timers.tick(60000);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(healthRequests, 1);
      assert.equal(environment.values["qr-scan-connector"]?.id, "connector-1");
    } finally {
      context.mock.timers.reset();
    }
  });
});

test("a delayed health rejection cannot clear a replacement while storage completion is pending", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "old", token: "old-token", code: "AB2CDE3F" };
  let finishOldHealth!: (response: HttpFixture) => void;
  const oldHealth = new Promise<HttpFixture>(resolve => { finishOldHealth = resolve; });
  let finishStorageWrite!: () => void;
  const storageCompleted = new Promise<void>(resolve => { finishStorageWrite = resolve; });
  const store = environment.chrome.storage.local.set;
  environment.chrome.storage.local.set = async values => {
    await store(values);
    if (values["qr-scan-connector"]) await storageCompleted;
  };
  const observed: string[] = [];
  environment.fetch = async url => {
    const path = String(url);
    observed.push(path);
    if (path.endsWith("connector=old")) return oldHealth;
    if (path.endsWith("/vapid-public-key")) return reply(200, { publicKey: "AQID" });
    if (path.endsWith("/connector-links/claim")) {
      return reply(201, { connector: { id: "replacement", token: "new-token", code: "EF4GH56J" } });
    }
    return reply(200, { status: "active" });
  };
  environment.registration = { pushManager: { async getSubscription() { return { toJSON: () => ({}) }; } } };
  environment.WebSocket = class extends EventTarget {};
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  await withBackground(environment, "stale-health", async () => {
    try {
      environment.chrome.runtime.onStartup.emit();
      await settle();
      assert.ok(observed.some(path => path.endsWith("connector=old")));
      const replacement = send(environment, { type: "connector.claim", token: "one-time", extensionId: environment.chrome.runtime.id });
      await settle();
      assert.equal(environment.values["qr-scan-connector"]?.id, "replacement");
      assert.ok(!observed.some(path => path.endsWith("connector=replacement")));
      finishOldHealth(reply(401, { error: "unauthorized" }));
      await settle();
      assert.equal(environment.values["qr-scan-connector"]?.id, "replacement");
      finishStorageWrite();
      assert.equal((await replacement).ok, true);
      assert.ok(observed.some(path => path.endsWith("connector=replacement")));
    } finally {
      finishStorageWrite();
      await settle();
    }
  });
});

test("a pending ACK from a revoked connector does not block or clear a replacement", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "old", token: "old-token", code: "AB2CDE3F" };
  environment.values["qr-scan-pending-acks"] = [{ connectorId: "old", code: "AB2CDE3F", eventId: "old-event", expiresAt: Date.now() + 60_000 }];
  let finishAck!: (response: HttpFixture) => void;
  const oldAck = new Promise<HttpFixture>(resolve => { finishAck = resolve; });
  let finishHealth!: (response: HttpFixture) => void;
  const oldHealth = new Promise<HttpFixture>(resolve => { finishHealth = resolve; });
  const observed: string[] = [];
  environment.fetch = async url => {
    const path = String(url);
    observed.push(path);
    if (path.endsWith("/ack?connector=old")) return oldAck;
    if (path.endsWith("/connector-health?connector=old")) return oldHealth;
    if (path.endsWith("/vapid-public-key")) return reply(200, { publicKey: "AQID" });
    if (path.endsWith("/connector-links/claim")) {
      return reply(201, { connector: { id: "replacement", token: "new-token", code: "EF4GH56J" } });
    }
    return reply(200, { status: "active" });
  };
  environment.registration = { pushManager: { async getSubscription() { return { toJSON: () => ({}) }; } } };
  environment.WebSocket = class extends EventTarget {};
  const storedConnector = () => environment.values["qr-scan-connector"];
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  await withBackground(environment, "stale-retry-ack", async () => {
    try {
      environment.chrome.runtime.onStartup.emit();
      await settle();
      assert.ok(observed.some(path => path.endsWith("/ack?connector=old")));
      assert.ok(observed.some(path => path.endsWith("/connector-health?connector=old")));
      finishHealth(reply(401, { error: "unauthorized" }));
      await settle();
      assert.equal(storedConnector(), undefined);

      const replacement = send(environment, { type: "connector.claim", token: "one-time", extensionId: environment.chrome.runtime.id });
      await settle();
      assert.equal(storedConnector()?.id, "replacement");
      assert.equal((await replacement).ok, true);

      finishAck(reply(401, { error: "unauthorized" }));
      await settle();
      assert.equal(storedConnector()?.id, "replacement");
      assert.ok(observed.some(path => path.endsWith("/connector-health?connector=replacement")));
    } finally {
      finishAck(reply(200, {}));
      finishHealth(reply(200, {}));
      await settle();
    }
  });
});

test("preserves the active socket after a failed write and fences delayed notifications during relink", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "old", token: "old-token", code: "AB2CDE3F" };
  const store = environment.chrome.storage.local.set;
  let rejectReplacement = true;
  environment.chrome.storage.local.set = async values => {
    if (rejectReplacement && values["qr-scan-connector"]) throw new Error("storage unavailable");
    await store(values);
  };
  let finishNotification!: () => void;
  const heldNotification = new Promise<void>(resolve => { finishNotification = resolve; });
  environment.chrome.notifications.create = () => heldNotification;
  const requests: string[] = [];
  environment.fetch = async url => {
    const path = String(url);
    requests.push(path);
    if (path.endsWith("/vapid-public-key")) return reply(200, { publicKey: "AQID" });
    if (path.endsWith("/connector-links/claim")) {
      return reply(201, { connector: { id: "replacement", token: "new-token", code: "EF4GH56J" } });
    }
    return reply(200, { status: "active" });
  };
  const sockets: TestSocket[] = [];
  class TestSocket extends EventTarget {
    readonly url: string;
    constructor(url: string) { super(); this.url = url; sockets.push(this); }
    close() { this.dispatchEvent(new Event("close")); }
  }
  environment.registration = { pushManager: { async getSubscription() { return { toJSON: () => ({}) }; } } };
  environment.WebSocket = TestSocket;
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  const claim = () => send(environment, { type: "connector.claim", token: "one-time", extensionId: environment.chrome.runtime.id });
  await withBackground(environment, "failed-write-and-delayed-notification", async () => {
    try {
      environment.chrome.runtime.onStartup.emit();
      await settle();
      assert.equal(sockets.length, 1);

      assert.equal((await claim()).ok, false);
      assert.equal(environment.values["qr-scan-connector"]?.id, "old");
      assert.equal(sockets.length, 1);
      assert.ok(sockets[0]);
      assert.match(sockets[0].url, /connector=old$/);

      assert.ok(sockets[0]);
      sockets[0].dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "handoff", eventId: "old-event" }) }));
      rejectReplacement = false;
      assert.equal((await claim()).ok, true);
      assert.ok(sockets[1]);
      assert.match(sockets[1].url, /connector=replacement$/);

      finishNotification();
      await settle();
      assert.ok(!requests.some(path => path.includes("/ack?")));
    } finally {
      finishNotification();
      await settle();
    }
  });
});

test("acknowledges a current-pair Push and preserves legacy notification without cross-pair ACK", async () => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "current", token: "current-token", code: "AB2CDE3F" };
  const acknowledgements: string[] = [];
  environment.fetch = async path => {
    if (String(path).includes("/ack?")) {
      acknowledgements.push(String(path));
      return reply(200, { status: "acknowledged" });
    }
    return reply(403, { error: "connector_unavailable" });
  };
  const push = event<[PushFixture]>();
  const workerScope = { addEventListener(type: string, listener: (event: PushFixture) => void) { if (type === "push") push.addListener(listener); } };
  async function deliver(eventId: string, code?: string, expiresAt = Date.now() + 60_000) {
    let completed: Promise<unknown> | undefined;
    push.emit({ data: { json: () => ({ type: "handoff", eventId, code, expiresAt }) }, waitUntil(promise) { completed = promise; } });
    await completed;
  }
  await withBackground(environment, "push-owner", async () => {
    await deliver("old", "EF4GH56J");
    await deliver("legacy");
    await deliver("expired", "AB2CDE3F", Date.now() - 1000);
    assert.deepEqual(acknowledgements, []);
    assert.deepEqual(environment.notifications.map(item => item.id), ["qr-scan-handoff:old", "qr-scan-handoff:legacy"]);
    await deliver("current", "AB2CDE3F");
    assert.equal(acknowledgements.length, 1);
    assert.ok(acknowledgements[0]);
    assert.match(acknowledgements[0], /connector=current$/);
  }, workerScope);
});

test("sends at most one server claim while a link is being replaced", async () => {
  const environment: ChromeEnvironment = createChrome();
  let finishClaim!: (response: HttpFixture) => void;
  const heldClaim = new Promise<HttpFixture>(resolve => { finishClaim = resolve; });
  let claims = 0;
  let vapidRequests = 0;
  let finishPreparation!: (response: HttpFixture) => void;
  const heldPreparation = new Promise<HttpFixture>(resolve => { finishPreparation = resolve; });
  environment.fetch = async path => {
    if (String(path).endsWith("/vapid-public-key")) {
      vapidRequests += 1;
      return vapidRequests === 1 ? heldPreparation : reply(200, { publicKey: "AQID" });
    }
    if (String(path).endsWith("/connector-links/claim")) {
      claims += 1;
      return heldClaim;
    }
    return reply(403, { error: "connector_unavailable" });
  };
  environment.registration = { pushManager: { async getSubscription() { return { toJSON: () => ({}) }; } } };
  const link = (token: string) => send(environment, { type: "connector.claim", token, extensionId: environment.chrome.runtime.id });
  await withBackground(environment, "concurrent-relink", async () => {
    try {
      const delayed = link("first-token");
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(vapidRequests, 1);
      assert.equal(claims, 0);
      const current = link("second-token");
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(claims, 1);
      assert.equal((await link("third-token")).ok, false);
      finishClaim(reply(201, { connector: { id: "second", code: "AB2CDE3F", token: "fixture-token" } }));
      assert.equal((await current).state?.connector?.id, "second");

      finishPreparation(reply(200, { publicKey: "AQID" }));
      assert.equal((await delayed).ok, false);
      assert.equal(claims, 1);
      assert.equal(environment.values["qr-scan-connector"]?.id, "second");
    } finally {
      finishPreparation(reply(503, {}));
      finishClaim(reply(503, {}));
    }
  });
});

test("clears a same-pair link revoked by the server after a failed write and accepts a fresh link", async (context) => {
  const environment: ChromeEnvironment = createChrome();
  environment.values["qr-scan-connector"] = { id: "old", token: "old-token", code: "AB2CDE3F" };
  let serverClaimed = false;
  let rejectReplacement = true;
  const store = environment.chrome.storage.local.set;
  environment.chrome.storage.local.set = async values => {
    if (rejectReplacement && values["qr-scan-connector"]) throw new Error("storage unavailable");
    await store(values);
  };
  environment.fetch = async url => {
    const path = String(url);
    if (path.endsWith("/vapid-public-key")) return reply(200, { publicKey: "AQID" });
    if (path.endsWith("/connector-links/claim")) {
      serverClaimed = true;
      return reply(201, { connector: { id: "replacement", token: "new-token", code: "AB2CDE3F" } });
    }
    if (serverClaimed && path.endsWith("connector=old")) return reply(401, { error: "unauthorized" });
    return reply(200, { status: "active" });
  };
  const sockets: TestSocket[] = [];
  class TestSocket extends EventTarget {
    constructor() { super(); sockets.push(this); }
    close() { this.dispatchEvent(new Event("close")); }
  }
  environment.registration = { pushManager: { async getSubscription() { return { toJSON: () => ({}) }; } } };
  environment.WebSocket = TestSocket;
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    const storedConnector = () => environment.values["qr-scan-connector"];
    const claim = (token: string) => send(environment, { type: "connector.claim", token, extensionId: environment.chrome.runtime.id });
    await withBackground(environment, "same-pair-write-failure", async () => {
      try {
        environment.chrome.runtime.onStartup.emit();
        await settle();
        assert.equal(sockets.length, 1);
        assert.equal((await claim("consumed-token")).error, "Web側からもう一度接続してください。");
        assert.equal(storedConnector()?.id, "old");
        assert.ok(sockets[0]);
        sockets[0].close();
        context.mock.timers.tick(5000);
        await settle();
        assert.equal(storedConnector(), undefined);
        rejectReplacement = false;
        assert.equal((await claim("fresh-token")).state?.connector?.id, "replacement");
        assert.equal(sockets.length, 2);
      } finally {
        await settle();
      }
    });
  } finally {
    context.mock.timers.reset();
  }
});
