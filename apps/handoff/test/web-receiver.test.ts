import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { NotificationFixture, WorkerFixtureEvent, WorkerFixtureHandler, WorkerFixtureScope } from "./web-receiver-fixtures.d.ts";

describe("web receiver markup", () => {
  it("describes mobile availability before pairing in both languages", async () => {
    const html = await SELF.fetch("https://qr.test/").then(response => response.text());
    const app = await SELF.fetch("https://qr.test/app.js").then(response => response.text());
    const setup = html.slice(html.indexOf('id="unpaired-panel"'), html.indexOf('id="pairing-panel"'));
    expect(setup).toContain('id="app-availability" data-i18n="appAvailability">スマホアプリはまだ配布していません。お持ちでない方は配布開始までお待ちください。</p>');
    expect(setup).toMatch(/id="app-availability"[\s\S]+id="start-pairing"[^>]+aria-describedby="inbox-description app-availability"/);
    expect(app).toContain("スマホアプリはまだ配布していません。お持ちでない方は配布開始までお待ちください。");
    expect(app).toContain("The mobile app is not yet available. If you don’t have it, please wait for its release.");
  });

  it("contains every direct id selector used by the pairing renderer", async () => {
    const [html, app] = await Promise.all([
      SELF.fetch("https://qr.test/").then((response) => response.text()),
      SELF.fetch("https://qr.test/app.js").then((response) => response.text())
    ]);
    for (const selector of ["#unpaired-panel", "#pairing-panel", "#inbox-panel", "#pair-code", "#pair-phrase", "#pair-expiry", "#pair-status", "#confirm-web"]) {
      expect(app).toContain(selector);
      expect(html).toContain(`id="${selector.slice(1)}"`);
    }
  });

  it("ships a closed-tab Push service worker and one web-owned Chrome connector setting", async () => {
    const [html, app, serviceWorker] = await Promise.all([
      SELF.fetch("https://qr.test/").then((response) => response.text()),
      SELF.fetch("https://qr.test/app.js").then((response) => response.text()),
      SELF.fetch("https://qr.test/service-worker.js").then((response) => response.text())
    ]);
    for (const selector of ["#notification-button", "#notification-status", "#device-count", "#device-details", "#connector-panel", "#connect-extension", "#disconnect-extension"]) {
      expect(app).toContain(selector);
      expect(html).toContain(`id="${selector.slice(1)}"`);
    }
    expect(serviceWorker).toContain('addEventListener("push"');
    expect(serviceWorker).toContain('addEventListener("notificationclick"');
    expect(serviceWorker).not.toContain("event.data.text");
    expect(serviceWorker).toContain('credentials: "same-origin"');
    expect(app).toContain('import { notificationPermissionState } from "/notification-state.js"');
    expect(app).toContain('setNotificationStatusKey(permissionState.statusKey, permissionState.isError)');
    expect(app).toContain('push_unavailable: t("pushUnavailable")');
    expect(app).toContain('showForegroundNotification');
    expect(app).toContain('スマホから新しい読み取り結果が届きました。');
    expect(app).not.toContain('body: event.data');
    expect(app).toContain('連携中のスマホ:');
    expect(app).toContain('acknowledgeEvent');
  });

  it("uses the handoff event id to replace, not re-alert, a redelivered web Push", async () => {
    const box = await receiver();
    await box.push();
    await box.push();
    expect(box.notifications.size).toBe(1);
    expect(box.notifications.get("qr-scan-handoff:event-1")?.options.renotify).toBe(false);
    expect(box.entries.size).toBe(0);

    for (const payload of [null, ["not", "an", "object"], { code: 7, eventId: null }]) {
      await box.dispatch("push", { data: { json: () => payload } });
    }
    await box.dispatch("push", { data: { json() { throw new SyntaxError(); } } });
    expect(box.notifications.size).toBe(5);
    expect(box.requests).toHaveLength(2);
  });

  it("keeps bounded retry state for transient ACKs and drops finished records", async () => {
    const box = await receiver();
    box.reply = async () => 503;
    await box.push(110_000);
    await box.push(120_000);
    expect(box.requests).toHaveLength(1);
    expect(await box.record()).toMatchObject({ attempts: 1, expiresAt: 110_000, nextAttemptAt: 101_000 });
    box.now += 1_000;
    box.reply = async () => 401;
    await box.dispatch("activate");
    expect(box.requests).toHaveLength(2);
    expect(box.entries.size).toBe(0);

    for (let i = 0; i < 70; i++) {
      box.entries.set(prefix + i, new Response(JSON.stringify({
        code, eventId: String(i), expiresAt: 102_000, attempts: 0, nextAttemptAt: box.now
      })));
    }
    box.reply = async () => 503;
    await box.push();
    expect(box.requests).toHaveLength(10);
    expect(box.maxAtWrite).toBeLessThanOrEqual(64);
    box.now = 102_000;
    await box.dispatch("activate");
    expect(box.requests).toHaveLength(11);
    expect(box.entries.size).toBe(0);
  });

  it("waits for overlapping Push, sync and message drains, then retries the reserved id after restart", async () => {
    const box = await receiver();
    let signal = () => {};
    const started = new Promise<void>((resolve) => { signal = resolve; });
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    box.reply = async () => { signal(); await hold; return 429; };
    const request = box.push(160_000);
    await started;
    expect(await box.record()).toMatchObject({ eventId, attempts: 1, nextAttemptAt: 101_000 });
    box.now += 1_000;
    const retry = box.retry();
    const sync = box.dispatch("sync", { tag: syncTag });
    const repeated = box.push(170_000);
    const pending = expect(sync).rejects.toThrow("pending");
    await Promise.resolve();
    release();
    await Promise.all([request, retry, pending, repeated]);
    expect(box.peak).toBe(1);
    expect(box.requests).toHaveLength(2);
    expect(box.registrations).toContain(syncTag);
    expect(await box.record()).toMatchObject({ eventId, attempts: 2, nextAttemptAt: 103_000, expiresAt: 160_000 });

    // A fresh script has no access to the previous queue or clock.
    const restarted = await receiver(box.entries);
    restarted.now = 102_999;
    await restarted.dispatch("activate");
    expect(restarted.requests).toEqual([]);
    restarted.now += 1;
    await restarted.retry();
    const ack = { path: "/api/v1/pairs/" + code + "/ack", body: JSON.stringify({ eventId }) };
    expect([...box.requests, ...restarted.requests]).toEqual([ack, ack, ack]);
    expect(restarted.entries.size).toBe(0);
  });

  it.each(["open", "match", "put", "stored"])("rechecks the original key after a one-off %s failure before draining", async failure => {
    const box = await receiver();
    box.failOnce = failure;
    box.reply = async () => 503;
    await box.push(150_000);
    expect(box.failOnce).toBe("");
    expect(box.requests).toHaveLength(1);
    expect(box.registrations).toEqual([syncTag]);
    const pending = { eventId, attempts: 1, expiresAt: 150_000, nextAttemptAt: 101_000 };
    expect(await box.record()).toMatchObject(pending);

    // Never overwrite the initial deadline or reset a reserved attempt.
    box.failOnce = "match";
    await box.push(190_000);
    expect(await box.record()).toMatchObject(pending);
    expect(box.requests).toHaveLength(1);
    const restarted = await receiver(box.entries);
    restarted.now = 101_000;
    await restarted.dispatch("activate");
    expect(restarted.requests).toEqual(box.requests);
    expect(restarted.entries.size).toBe(0);
  });

  it("stops after a second failed lookup without overwriting a pending record", async () => {
    const box = await receiver();
    box.reply = async () => 429;
    await box.push(120_000);
    const pending = await box.record();
    const before = box.lookups;
    box.failRead = "lookup";
    await expect(box.push(160_000)).rejects.toThrow("unavailable");
    expect(box.lookups - before).toBe(2);
    expect(await box.record()).toEqual(pending);
    expect(box.requests).toHaveLength(1);
  });

  it.each(["lookup", "body"])("retains records after a temporary %s error and drops malformed JSON", async (failure) => {
    const box = await receiver();
    box.reply = async () => 503;
    await box.push(150_000);
    box.now += 1_000;
    box.entries.set(prefix + "malformed", new Response("not JSON"));
    box.entries.set(prefix + "invalid", new Response(JSON.stringify({ code, eventId, attempts: -1 })));
    box.failRead = failure;
    await box.retry();
    expect(box.entries.size).toBe(1);
    expect(await box.record()).toMatchObject({ eventId, attempts: 1 });
    expect(box.requests).toHaveLength(1);
    box.failRead = "";
    box.reply = async () => 204;
    await box.retry();
    expect(box.requests).toHaveLength(2);
    expect(box.entries.size).toBe(0);
  });

  it("expires the fifth failed attempt and only tries a legacy record once", async () => {
    const box = await receiver();
    box.reply = async () => { throw new Error("offline"); };
    await box.push(200_000);
    for (const backoff of [1_000, 2_000, 4_000, 8_000]) {
      box.now += backoff;
      await box.retry();
    }
    expect(box.requests).toHaveLength(5);
    expect(box.entries.size).toBe(0);
    box.entries.set(prefix + eventId, new Response(JSON.stringify({ code, eventId })));
    await box.retry();
    expect(box.requests).toHaveLength(6);
    expect(box.entries.size).toBe(0);
  });

  it("opens the inbox from a Push notification without using the destination data", async () => {
    const box = await receiver();
    let closed = false;
    await box.dispatch("notificationclick", {
      notification: { data: { inbox: "https://outside.example/", code, eventId }, close() { closed = true; } }
    });
    expect(closed).toBe(true);
    expect(box.opened).toEqual(["https://qr.test/"]);
    expect(box.requests).toEqual([]);
  });
});

const eventId = "event-1";
const code = "AB2CDE3F";
const syncTag = "qr-scan-handoff-ack";
const prefix = "https://qr.test/__qr-scan-ack/" + code + "/";

async function receiver(entries = new Map<string, Response>()) {
  const source = await SELF.fetch("https://qr.test/service-worker.js").then((response) => response.text());
  const handlers = new Map<string, WorkerFixtureHandler>();
  const notifications = new Map<string, NotificationFixture>();
  const requests: { path: string; body: string }[] = [];
  const opened: string[] = [];
  const registrations: string[] = [];
  const box = {
    entries, notifications, requests, registrations, opened, maxAtWrite: 0,
    now: 100_000, failRead: "", failOnce: "", lookups: 0, active: 0, peak: 0, reply: async () => 204,
    async record(): Promise<unknown> { return entries.get(prefix + eventId)?.clone().json(); },
    async dispatch(name: string, details: Omit<WorkerFixtureEvent, "waitUntil"> = {}) {
      const handler = handlers.get(name);
      if (!handler) throw new Error("Missing handler for " + name);
      const work: Promise<unknown>[] = [];
      handler({ ...details, waitUntil(promise) { work.push(promise); } });
      expect(work).toHaveLength(1);
      await Promise.all(work);
    },
    push(expiresAt?: number) {
      return box.dispatch("push", { data: { json: () => ({ type: "handoff", eventId, code, expiresAt }) } });
    },
    retry() { return box.dispatch("message", { data: { type: "retry-handoff-acks" } }); }
  };
  const scope: WorkerFixtureScope = {
    addEventListener(type, handler) { handlers.set(type, handler); },
    registration: {
      async showNotification(title, options) { notifications.set(options.tag, { title, options }); },
      sync: { async register(tag) { registrations.push(tag); } }
    },
    location: { origin: "https://qr.test" },
    clients: { async matchAll() { return []; }, async openWindow(url) { opened.push(url); } }
  };
  function failOnce(operation: string) {
    if (box.failOnce !== operation) return;
    box.failOnce = "";
    throw new Error("transient " + operation);
  }
  const cache = {
    async put(key: Request, value: Response) {
      failOnce("put");
      entries.set(key.url, value);
      failOnce("stored");
      box.maxAtWrite = Math.max(box.maxAtWrite, entries.size);
    },
    async keys() { return [...entries.keys()].map((url) => new Request(url)); },
    async match(key: Request) {
      if (key.url === prefix + eventId) {
        box.lookups++;
        failOnce("match");
        if (box.failRead === "lookup") throw new Error("unavailable");
        if (box.failRead === "body") {
          const response = new Response("partially read");
          await response.text();
          return response;
        }
      }
      return entries.get(key.url)?.clone();
    },
    async delete(key: Request) { return entries.delete(key.url); }
  };
  async function deliver(path: string, request: { body: string }) {
    requests.push({ path, body: request.body });
    box.peak = Math.max(box.peak, ++box.active);
    try { return new Response(null, { status: await box.reply() }); }
    finally { box.active--; }
  }
  // Only execute the locally built script served by the test Worker.
  // Inject collaborators per instance without replacing runtime globals.
  const start = new Function("self", "Date", "caches", "fetch", source);
  start.call(scope, scope, { now: () => box.now }, { open: async () => { failOnce("open"); return cache; } }, deliver);
  return box;
}
