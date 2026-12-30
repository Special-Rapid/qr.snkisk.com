import assert from "node:assert/strict";
import test from "node:test";
import { withFixtureGlobals } from "./fixture-globals.mts";

// 本物のDOM/Chrome型へ偽装せず、このテストが用意する部分fixtureを表す。
interface NodeEventFixture { target: NodeFixture }
interface NodeFixture {
  attributes: Map<string, string>;
  listeners: Map<string, (event: NodeEventFixture) => unknown>;
  addEventListener(type: string, listener: (event: NodeEventFixture) => unknown): void;
  trigger(type: string, event?: NodeEventFixture): Promise<unknown>;
  setAttribute(name: string, value: unknown): void;
  dataset: Record<string, string>;
  disabled: boolean;
  hidden: boolean;
  click(): void;
  clicked?: boolean;
  href?: string;
  download?: string;
  textContent: string;
  value: string;
}
interface TabFixture { id: number; windowId: number; url?: string }
interface EnvironmentOptions {
  captureVisibleTab: (windowId: number, options?: { format: string }) => Promise<string>;
  activeTab?: TabFixture;
  queryActiveTab?: () => Promise<TabFixture[]>;
  preferences?: Record<string, unknown>;
  systemDark?: boolean;
  systemLanguage?: string;
  storageGet?: () => Promise<{ popup_preferences: unknown }>;
}
function createNode(): NodeFixture {
  return {
    attributes: new Map<string, string>(),
    listeners: new Map<string, (event: NodeEventFixture) => unknown>(),
    addEventListener(type: string, listener: (event: NodeEventFixture) => unknown) { this.listeners.set(type, listener); },
    async trigger(this: NodeFixture, type: string, event: NodeEventFixture = { target: this }) { return this.listeners.get(type)?.(event); },
    setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); },
    dataset: {},
    disabled: false,
    hidden: false,
    click() { this.clicked = true; },
    textContent: "",
    value: ""
  };
}

function createCanvasNode() {
  return {
    ...createNode(),
    width: 216,
    height: 216,
    toBlob(callback: (blob: Blob) => void) { callback(new Blob(["png"], { type: "image/png" })); },
    getContext: () => ({
      clearRect() {},
      fillRect() {},
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData() {}
    })
  };
}

function createEnvironment({ captureVisibleTab, activeTab = { id: 71, windowId: 17 }, queryActiveTab = async () => [activeTab], preferences = {}, systemDark = false, systemLanguage = "ja-JP", storageGet = async () => ({ popup_preferences: preferences }) }: EnvironmentOptions) {
  const downloads: { href: string | undefined; filename: string | undefined }[] = [];
  const scanPageButton = createNode();
  const scanButtonContent = createNode();
  const scanLoading = createNode();
  const fileInput = createNode();
  const status = createNode();
  const results = createNode();
  const resultList = { ...createNode(), replaceChildren() {} };
  const currentUrlQrFrame = createNode();
  const currentUrlQr = createCanvasNode();
  const currentUrlLoading = createNode();
  const currentUrlUnavailable = createNode();
  const currentUrlValue = createNode();
  const currentUrlStatus = createNode();
  const copyCurrentUrlButton = createNode();
  const downloadCurrentUrlSvgButton = createNode();
  const downloadCurrentUrlPngButton = createNode();
  const themeSystem = { ...createNode(), dataset: { preference: "theme", value: "system" } };
  const themeLight = { ...createNode(), dataset: { preference: "theme", value: "light" } };
  const themeDark = { ...createNode(), dataset: { preference: "theme", value: "dark" } };
  const languageJa = { ...createNode(), dataset: { preference: "language", value: "ja" } };
  const languageEn = { ...createNode(), dataset: { preference: "language", value: "en" } };
  const preferenceButtons = [themeSystem, themeLight, themeDark, languageJa, languageEn];
  const themeColorMeta = createNode();
  const dataset: Record<string, string> = {};
  const style: Record<string, string> = {};
  const elements = new Map([
    ["#scan-page", scanPageButton],
    [".button-content", scanButtonContent],
    ["#scan-loading", scanLoading],
    ["#image-file", fileInput],
    ["#status", status],
    ["#results", results],
    ["#result-list", resultList],
    ["#current-url-qr-frame", currentUrlQrFrame],
    ["#current-url-qr", currentUrlQr],
    ["#current-url-loading", currentUrlLoading],
    ["#current-url-unavailable", currentUrlUnavailable],
    ["#current-url-value", currentUrlValue],
    ["#current-url-status", currentUrlStatus],
    ["#copy-current-url", copyCurrentUrlButton],
    ["#download-current-url-svg", downloadCurrentUrlSvgButton],
    ["#download-current-url-png", downloadCurrentUrlPngButton]
  ]);

  return {
    elements: {
      scanPageButton,
      scanButtonContent,
      scanLoading,
      fileInput,
      status,
      results,
      currentUrlQrFrame,
      currentUrlQr,
      currentUrlLoading,
      currentUrlUnavailable,
      currentUrlValue,
      currentUrlStatus,
      copyCurrentUrlButton,
      downloadCurrentUrlSvgButton,
      downloadCurrentUrlPngButton,
      themeSystem,
      themeLight,
      themeDark,
      languageJa,
      languageEn
    },
    chrome: {
      tabs: {
        query: queryActiveTab,
        captureVisibleTab
      },
      storage: { local: { get: storageGet, async set(next: { popup_preferences: Record<string, unknown> }) { Object.assign(preferences, next.popup_preferences); } } }
    },
    document: {
      documentElement: { lang: "ja", dataset, style },
      querySelector: (selector: string) => selector === 'meta[name="theme-color"]' ? themeColorMeta : elements.get(selector),
      querySelectorAll: (selector: string) => selector === "[data-preference]" ? preferenceButtons : [],
      createElement: (tag: string) => {
        if (tag !== "canvas") {
          const node = createNode();
          if (tag === "a") node.click = () => { downloads.push({ href: node.href, filename: node.download }); };
          return node;
        }
        return {
          width: 0,
          height: 0,
          toBlob(callback: (blob: Blob) => void) { callback(new Blob(["png"], { type: "image/png" })); },
          getContext: () => ({
            clearRect() {},
            fillRect() {},
            createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
            putImageData() {},
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 })
          })
        };
      }
    },
    downloads,
    navigator: { language: systemLanguage, languages: [systemLanguage], clipboard: { async writeText() {} } },
    matchMedia: () => ({ matches: systemDark, addEventListener() {} })
  };
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out while waiting for popup state");
}

async function withPopup(environment: ReturnType<typeof createEnvironment>, suffix: string, run: () => Promise<void>) {
  const { chrome, document, matchMedia, navigator } = environment;
  class Image {
    naturalWidth = 1;
    naturalHeight = 1;
    declare source: string;
    declare onload: (() => void) | undefined;

    set src(value: string) {
      this.source = value;
      queueMicrotask(() => {
        assert.ok(this.onload);
        this.onload();
      });
    }
  }

  await withFixtureGlobals({ chrome, document, matchMedia, navigator, Image }, async () => {
    await import(new URL(`../src/popup.mts?popup-test=${suffix}`, import.meta.url).href);
    await run();
  });
}

async function withClipboard(writeText: (text: string) => Promise<void>, action: () => Promise<void>) {
  await withFixtureGlobals({ navigator: { clipboard: { writeText } } }, action);
}

test("restores the original navigator and every popup global on a failed import", async () => {
  const keys = ["chrome", "document", "matchMedia", "navigator", "Image", "navigatorDescriptor"];
  const snapshot = () => keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  const before = snapshot();
  const failure = new Error("popup initialization failed");
  const environment = createEnvironment({ captureVisibleTab: async () => "" });
  environment.document.querySelector = () => { throw failure; };
  await assert.rejects(withPopup(environment, "failed-import", async () => {
    assert.fail("unexpected popup startup");
  }), error => error === failure);
  assert.deepEqual(snapshot(), before);
});

test("restores the active clipboard after a nested failure and restores the original at exit", async () => {
  const snapshot = () => Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const before = snapshot();
  const failure = new Error("copy rejected");
  await withClipboard(async () => {}, async () => {
    const outer = snapshot();
    await assert.rejects(withClipboard(async () => {}, async () => {
      assert.notDeepEqual(snapshot(), outer);
      throw failure;
    }), error => error === failure);
    assert.deepEqual(snapshot(), outer);
  });
  assert.deepEqual(snapshot(), before);
});

test("automatically captures the active tab and replaces the loader when decoding completes", async () => {
  let capturedWindowId: number | undefined;
  let finishCapture!: (data: string) => void;
  const environment = createEnvironment({
    captureVisibleTab: async (windowId) => {
      capturedWindowId = windowId;
      return new Promise<string>((resolve) => { finishCapture = resolve; });
    }
  });
  await withPopup(environment, "success", async () => {
    assert.equal(environment.elements.scanPageButton.disabled, true);
    assert.equal(environment.elements.scanButtonContent.hidden, true);
    assert.equal(environment.elements.scanLoading.hidden, false);
    finishCapture("data:image/png;base64,AA==");
    await waitFor(() => environment.elements.scanPageButton.disabled === false);
    assert.equal(capturedWindowId, 17);
    assert.equal(environment.elements.scanButtonContent.hidden, false);
    assert.equal(environment.elements.scanLoading.hidden, true);
    assert.match(environment.elements.status.textContent, /QRコードが見つかりませんでした/);
  });
});

test("reports a protected-page capture failure after automatic scanning", async () => {
  const environment = createEnvironment({
    captureVisibleTab: async () => {
      throw new Error("Cannot access contents of url");
    }
  });
  await withPopup(environment, "protected-page", async () => {
    await waitFor(() => environment.elements.scanPageButton.disabled === false);
    assert.equal(environment.elements.scanLoading.hidden, true);
    assert.match(environment.elements.status.textContent, /Chromeの保護ページ/);
  });
});

test("renders the current normal Web URL as a QR code without changing page scanning", async () => {
  const environment = createEnvironment({
    activeTab: { id: 71, windowId: 17, url: "https://example.com/current-page" },
    captureVisibleTab: async () => "data:image/png;base64,AA=="
  });
  await withPopup(environment, "current-url-ready", async () => {
    await waitFor(() => environment.elements.currentUrlQr.hidden === false);
    assert.equal(environment.elements.currentUrlValue.textContent, "https://example.com/current-page");
    assert.equal(environment.elements.copyCurrentUrlButton.disabled, false);
    assert.equal(environment.elements.downloadCurrentUrlSvgButton.disabled, false);
    assert.equal(environment.elements.downloadCurrentUrlPngButton.disabled, false);
    assert.equal(environment.elements.currentUrlQrFrame.dataset['state'], "ready");
    assert.match(environment.elements.currentUrlStatus.textContent, /別の端末/);
  });
});

test("makes browser-internal pages unavailable for current URL QR generation", async () => {
  const environment = createEnvironment({
    activeTab: { id: 71, windowId: 17, url: "chrome://extensions" },
    captureVisibleTab: async () => "data:image/png;base64,AA=="
  });
  await withPopup(environment, "current-url-unsupported", async () => {
    await waitFor(() => environment.elements.currentUrlQrFrame.dataset['state'] === "unsupported");
    assert.equal(environment.elements.currentUrlQr.hidden, true);
    assert.equal(environment.elements.copyCurrentUrlButton.disabled, true);
    assert.equal(environment.elements.downloadCurrentUrlSvgButton.disabled, true);
    assert.equal(environment.elements.downloadCurrentUrlPngButton.disabled, true);
    assert.match(environment.elements.currentUrlStatus.textContent, /通常のWebページ/);
  });
});

test("explains how to recover when the current tab cannot be read", async () => {
  const environment = createEnvironment({
    captureVisibleTab: async () => "data:image/png;base64,AA==",
    queryActiveTab: async () => { throw new Error("tab_query_failed"); }
  });
  await withPopup(environment, "current-url-error", async () => {
    await waitFor(() => environment.elements.currentUrlQrFrame.dataset['state'] === "error");
    assert.equal(environment.elements.currentUrlQr.hidden, true);
    assert.equal(environment.elements.copyCurrentUrlButton.disabled, true);
    assert.match(environment.elements.currentUrlStatus.textContent, /もう一度ポップアップを開いて/);
  });
});

test("keeps an oversized Web URL available to copy when it cannot fit in a QR code", async () => {
  const oversizedUrl = `https://example.com/?q=${"x".repeat(2500)}`;
  const environment = createEnvironment({
    activeTab: { id: 71, windowId: 17, url: oversizedUrl },
    captureVisibleTab: async () => "data:image/png;base64,AA=="
  });
  await withPopup(environment, "current-url-too-large", async () => {
    await waitFor(() => environment.elements.currentUrlQrFrame.dataset['state'] === "too-large");
    assert.equal(environment.elements.currentUrlQr.hidden, true);
    assert.equal(environment.elements.currentUrlUnavailable.hidden, false);
    assert.equal(environment.elements.currentUrlValue.textContent, oversizedUrl);
    assert.equal(environment.elements.copyCurrentUrlButton.disabled, false);
    assert.equal(environment.elements.downloadCurrentUrlSvgButton.disabled, true);
    assert.equal(environment.elements.downloadCurrentUrlPngButton.disabled, true);
    assert.match(environment.elements.currentUrlStatus.textContent, /容量を超え/);
  });
});

test("copies the generated current URL and preserves it when copying fails", async () => {
  const environment = createEnvironment({
    activeTab: { id: 71, windowId: 17, url: "https://example.com/current-page" },
    captureVisibleTab: async () => "data:image/png;base64,AA=="
  });
  await withPopup(environment, "current-url-copy", async () => {
    await waitFor(() => environment.elements.currentUrlQr.hidden === false);
    let copiedValue = "";
    await withClipboard(async (value) => { copiedValue = value; }, async () => {
      await environment.elements.copyCurrentUrlButton.trigger("click");
    });
    assert.equal(copiedValue, "https://example.com/current-page");
    assert.match(environment.elements.currentUrlStatus.textContent, /コピーしました/);

    await withClipboard(async () => { throw new Error("clipboard_denied"); }, async () => {
      await environment.elements.copyCurrentUrlButton.trigger("click");
    });
    assert.equal(environment.elements.currentUrlValue.textContent, "https://example.com/current-page");
    assert.match(environment.elements.currentUrlStatus.textContent, /選択してコピー/);
  });
});

test("saves the ready current-page QR only as local SVG and high-resolution PNG", async () => {
  const environment = createEnvironment({
    activeTab: { id: 71, windowId: 17, url: "https://example.com/current-page" },
    captureVisibleTab: async () => "data:image/png;base64,AA=="
  });
  await withPopup(environment, "current-url-downloads", async () => {
    await waitFor(() => environment.elements.currentUrlQr.hidden === false);
    await environment.elements.downloadCurrentUrlSvgButton.trigger("click");
    await environment.elements.downloadCurrentUrlPngButton.trigger("click");
    assert.deepEqual(environment.downloads.map((entry) => entry.filename), ["qr-scan-current-url.svg", "qr-scan-current-url.png"]);
    assert.match(environment.elements.currentUrlStatus.textContent, /高解像度PNG/);
  });
});

test("loads, applies, and persists the popup theme and language preferences", async () => {
  const preferences = { theme: "dark", language: "en" };
  const environment = createEnvironment({
    preferences,
    activeTab: { id: 71, windowId: 17, url: "https://example.com/current-page" },
    captureVisibleTab: async () => "data:image/png;base64,AA=="
  });
  await withPopup(environment, "popup-preferences", async () => {
    await waitFor(() => environment.document.documentElement.lang === "en");
    assert.equal(environment.document.documentElement.dataset['theme'], "dark");
    assert.equal(environment.elements.themeDark.attributes.get("aria-pressed"), "true");
    await environment.elements.languageJa.trigger("click");
    assert.equal(environment.document.documentElement.lang, "ja");
    assert.deepEqual(preferences, { theme: "dark", language: "ja" });
    await environment.elements.themeSystem.trigger("click");
    assert.equal(environment.document.documentElement.dataset['theme'], "system");
    assert.equal(environment.elements.themeSystem.attributes.get("aria-pressed"), "true");
  });
});

test("continues with system Japanese preferences when local storage cannot be read", async () => {
  const environment = createEnvironment({
    storageGet: async () => { throw new Error("storage_unavailable"); },
    activeTab: { id: 71, windowId: 17, url: "https://example.com/current-page" },
    captureVisibleTab: async () => "data:image/png;base64,AA=="
  });
  await withPopup(environment, "popup-preferences-storage-error", async () => {
    await waitFor(() => environment.elements.currentUrlQr.hidden === false);
    assert.equal(environment.document.documentElement.lang, "ja");
    assert.equal(environment.document.documentElement.dataset['theme'], "system");
  });
});

test("uses the supported OS language when no saved language preference exists", async () => {
  const environment = createEnvironment({
    systemLanguage: "en-US",
    preferences: {},
    activeTab: { id: 71, windowId: 17, url: "https://example.com/current-page" },
    captureVisibleTab: async () => "data:image/png;base64,AA=="
  });
  await withPopup(environment, "popup-preferences-system-language", async () => {
    await waitFor(() => environment.document.documentElement.lang === "en");
    assert.equal(environment.elements.languageEn.attributes.get("aria-pressed"), "true");
  });
});
