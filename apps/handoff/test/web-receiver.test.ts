import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { NotificationFixture, WorkerFixtureExecutor, WorkerFixtureGlobals, WorkerFixtureHandler, WorkerFixtureScope } from "./web-receiver-fixtures.d.ts";

describe("web receiver markup", () => {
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
    const serviceWorker = await SELF.fetch("https://qr.test/service-worker.js").then((response) => response.text());
    const handlers = new Map<string, WorkerFixtureHandler>();
    const notifications = new Map<string, NotificationFixture>();
    const entries = new Map<string, unknown>();
    const previousCaches = (globalThis as unknown as WorkerFixtureGlobals).caches;
    const previousFetch = globalThis.fetch;
    (globalThis as unknown as WorkerFixtureGlobals).caches = { async open() { return {
      async put(key: Request, value: unknown) { entries.set(key.url, value); },
      async keys() { return [...entries.keys()].map((url) => new Request(url)); },
      async match(key: Request) { return entries.get(key.url); },
      async delete(key: Request) { return entries.delete(key.url); }
    }; } };
    (globalThis as unknown as WorkerFixtureGlobals).fetch = async () => ({ ok: true });
    const scope: WorkerFixtureScope = {
      addEventListener(type, handler) { handlers.set(type, handler); },
      registration: { async showNotification(title, options) { notifications.set(options.tag, { title, options }); }, sync: { async register() {} } },
      location: { origin: "https://qr.test" },
      clients: { async matchAll() { return []; }, async openWindow() {} }
    };
    try {
      (new Function("self", serviceWorker) as WorkerFixtureExecutor)(scope);
      const deliver = async () => {
        let completed: Promise<unknown> | undefined;
        handlers.get("push")!({ data: { json() { return { type: "handoff", eventId: "event-1", code: "AB2CDE3F" }; } }, waitUntil(promise) { completed = promise; } });
        await completed;
      };
      await deliver();
      await deliver();

      expect(notifications.size).toBe(1);
      expect(notifications.get("qr-scan-handoff:event-1")?.options.renotify).toBe(false);
      expect(entries.size).toBe(0);
    } finally {
      (globalThis as unknown as WorkerFixtureGlobals).caches = previousCaches;
      (globalThis as unknown as WorkerFixtureGlobals).fetch = previousFetch;
    }
  });

  it("keeps bounded retry state for transient ACKs and drops finished records", async () => {
    const serviceWorker = await SELF.fetch("https://qr.test/service-worker.js").then((response) => response.text());
    const handlers = new Map<string, WorkerFixtureHandler>();
    const entries = new Map<string, Response>();
    const globals = globalThis as unknown as WorkerFixtureGlobals;
    const { caches: originalCache, fetch: originalFetch } = globals;
    let reply = 503;
    let now = 100_000;
    let requests = 0;
    let maxAtWrite = 0;
    globals.caches = { async open() { return {
      async put(key: Request, value: Response) {
        entries.set(key.url, value);
        maxAtWrite = Math.max(maxAtWrite, entries.size);
      },
      async keys() { return [...entries.keys()].map((url) => new Request(url)); },
      async match(key: Request) { return entries.get(key.url)?.clone(); },
      async delete(key: Request) { return entries.delete(key.url); }
    }; } };
    globals.fetch = async () => { requests += 1; return new Response(null, { status: reply }); };
    const scope: WorkerFixtureScope = {
      addEventListener(type, handler) { handlers.set(type, handler); },
      registration: { async showNotification() {}, sync: { async register() {} } },
      location: { origin: "https://qr.test" },
      clients: { async matchAll() { return []; }, async openWindow() {} }
    };
    try {
      new Function("self", "Date", serviceWorker)(scope, { now: () => now });
      const trigger = async (type: string, expiresAt?: number) => {
        let done: Promise<unknown> | undefined;
        handlers.get(type)!({
          ...(type === "push" ? { data: { json: () => ({ eventId: "event-1", code: "AB2CDE3F", expiresAt }) } } : {}),
          waitUntil(promise) { done = promise; }
        });
        await done;
      };

      await trigger("push", 110_000);
      await trigger("push", 120_000);
      expect(requests).toBe(1);
      const retained = entries.values().next().value;
      expect(await retained?.clone().json()).toMatchObject({ attempts: 1, expiresAt: 110_000, nextAttemptAt: 101_000 });

      now += 1_000;
      reply = 401;
      await trigger("activate");
      expect(requests).toBe(2);
      expect(entries.size).toBe(0);

      const prefix = "https://qr.test/__qr-scan-ack/AB2CDE3F/";
      for (let i = 0; i < 70; i += 1) {
        entries.set(prefix + i, new Response(JSON.stringify({
          code: "AB2CDE3F", eventId: String(i), expiresAt: 102_000, attempts: 0, nextAttemptAt: now
        })));
      }
      reply = 503;
      await trigger("push");
      expect(requests).toBe(10);
      expect(maxAtWrite).toBeLessThanOrEqual(64);

      now = 102_000;
      await trigger("activate");
      expect(requests).toBe(11);
      expect(entries.size).toBe(0);
    } finally {
      globals.caches = originalCache;
      globals.fetch = originalFetch;
    }
  });

  it("opens the inbox from a Push notification without using the destination data", async () => {
    const serviceWorker = await SELF.fetch("https://qr.test/service-worker.js").then((response) => response.text());
    const handlers = new Map<string, WorkerFixtureHandler>();
    const opened: string[] = [];
    const previousFetch = globalThis.fetch;
    let fetched = false;
    (globalThis as unknown as WorkerFixtureGlobals).fetch = async () => { fetched = true; };
    const scope: WorkerFixtureScope = {
      addEventListener(type, handler) { handlers.set(type, handler); },
      location: { origin: "https://qr.test" },
      clients: { async matchAll() { return []; }, async openWindow(url) { opened.push(url); } }
    };
    try {
      (new Function("self", serviceWorker) as WorkerFixtureExecutor)(scope);
      let completed: Promise<unknown> | undefined;
      handlers.get("notificationclick")!({
        notification: { data: { inbox: "https://outside.example/", code: "AB2CDE3F", eventId: "event-1" }, close() {} },
        waitUntil(promise) { completed = promise; }
      });
      await completed;
      expect(opened).toEqual(["https://qr.test/"]);
      expect(fetched).toBe(false);
    } finally {
      (globalThis as unknown as WorkerFixtureGlobals).fetch = previousFetch;
    }
  });
});
