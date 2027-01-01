import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import QRCode from "qrcode";
import { chromium } from "playwright";
import { value } from "./fixture-desktop.mts";

const output = "output/browser";
const fixture = "https://qr.snkisk.com/";
const root = await realpath("dist");
const profile = await mkdtemp(join(tmpdir(), "qr-isolated-"));
await mkdir(output, { recursive: true });
try {
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    locale: "ja-JP",
    viewport: { width: 400, height: 900 },
    args: [
      "--disable-extensions-except=" + root,
      "--load-extension=" + root,
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--proxy-server=http://127.0.0.1:9",
      "--disable-background-networking",
    ],
  });
  try {
    const errors: string[] = [];
    context.setDefaultTimeout(10_000);
    context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.name)));
    // Fulfil the only allowed page in memory. No claim or Push subscription.
    await context.route(/^https?:/, (route) => {
      const r = route.request();
      if (r.url() === fixture && r.resourceType() === "document") {
        return route.fulfill({ contentType: "text/html", body: "<!doctype html><meta charset=utf-8><title>Fixture</title><p>Fixture</p>" });
      }
      if (r.url() === fixture + "favicon.ico") return route.fulfill({ status: 204 });
      errors.push(r.resourceType());
      return route.abort();
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const url = new URL(worker.url());
    assert.equal(url.protocol, "chrome-extension:");
    assert.equal(url.pathname, "/handoff-background.js");
    const web = await context.newPage();
    await web.goto(fixture);
    const bridge = await web.evaluate((id) => new Promise<boolean>((resolve) => {
      const limit = setTimeout(() => resolve(false), 3000);
      window.addEventListener("message", (event: MessageEvent<unknown>) => {
        const msg = event.data;
        if (event.source !== window || event.origin !== location.origin ||
            typeof msg !== "object" || !msg || !("source" in msg) || msg.source !== "qr-scan-extension" ||
            !("type" in msg) || msg.type !== "ready" || !("extensionId" in msg)) return;
        clearTimeout(limit);
        resolve(msg.extensionId === id);
      });
      window.postMessage({ source: "qr-scan-web", type: "page-ready" }, location.origin);
    }), url.hostname);
    assert.equal(bridge, true);

    const page = await context.newPage();
    await page.goto(new URL("/popup.html", url).href);
    const file = page.locator("#image-file");
    for (const key of ["Enter", "Space"]) {
      await page.locator('#scan-page[aria-busy="false"]').waitFor();
      const scan = page.locator("#scan-page");
      await scan.focus();
      await page.keyboard.press("Tab");
      assert.ok(await file.evaluate((element) => element === document.activeElement));
      assert.equal(await page.locator('label[for="image-file"]').evaluate((label) => getComputedStyle(label).outlineStyle), "solid");
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.keyboard.press(key)]);
      await chooser.setFiles([]);
      await page.keyboard.press("Shift+Tab");
      assert.ok(await scan.evaluate((element) => element === document.activeElement));
      await page.reload();
    }
    await page.locator('#scan-page[aria-busy="false"]').waitFor();
    const qr = await QRCode.toDataURL(value, { errorCorrectionLevel: "H", margin: 5, width: 900 });
    const encoded = qr.split(",")[1];
    if (!encoded) throw new Error("Missing QR fixture data");
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), file.click()]);
    await picker.setFiles({ name: "synthetic.png", mimeType: "image/png", buffer: Buffer.from(encoded, "base64") });
    await page.locator("#result-list").getByText(value, { exact: true }).waitFor();
    assert.equal(await page.locator("#result-list a").count(), 0);
    await page.screenshot({ path: join(output, "decoded.png"), fullPage: true });
    await file.setInputFiles({ name: "broken.png", mimeType: "image/png", buffer: Buffer.from("not an image") });
    await page.locator("#results").waitFor({ state: "hidden" });
    await page.locator('#status[data-tone="error"]').waitFor();
    const message = await page.locator("#status").innerText();
    assert.ok(message);
    await page.screenshot({ path: join(output, "invalid.png"), fullPage: true });
    await file.setInputFiles({ name: "retry.png", mimeType: "image/png", buffer: Buffer.from(encoded, "base64") });
    await page.locator("#result-list").getByText(value, { exact: true }).waitFor();
    assert.equal(await page.locator("#result-list li").count(), 1);
    assert.deepEqual(errors, []);
    await writeFile(join(output, "results.json"), JSON.stringify({ bridge, decoded: value, message, errors }, null, 2) + "\n");
  } finally {
    await context.close();
  }
} finally {
  await rm(profile, { recursive: true, force: true });
}
