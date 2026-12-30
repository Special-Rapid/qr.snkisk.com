import { createPeerClient } from "/peers.js";
import { createScanner } from "/scanner.js";
// 既存HTMLとown stateの型。外部JSONはunknownで受け、葉の投影は既存アクセスを記述する。
type Locale = "ja" | "en";
type Theme = "system" | "light" | "dark";
type Preferences = { theme: Theme; locale: Locale };
type CredentialFields = { code?: unknown; token?: unknown; status?: unknown; receiverId?: unknown; phrase?: unknown; expiresAt?: unknown; peerLabel?: unknown; selfConfirmed?: unknown; role?: unknown };
type EventFields = { id?: unknown; host?: unknown; data?: unknown; createdAt?: unknown; openUrl?: unknown; expiresAt?: unknown };
type ConnectorFields = { extensionId?: unknown };
type PendingAck = { attempt: number; expiresAt: number; timer: number };
type ReceiverState = {
  pairing: boolean; credential: CredentialFields | null | undefined; socket: WebSocket | null; poll: number | null;
  events: Map<unknown, EventFields>; extensionId: unknown; connector: ConnectorFields | null | undefined; connectorError: unknown;
  pendingAcks: Map<unknown, PendingAck>; preferences: Preferences; activeView: unknown;
  notification: { enabled: boolean; statusKey: string; status: string; isError: boolean; supported: boolean };
};
type ApiOptions = Omit<RequestInit, "body"> & { body?: unknown };
type Fields = Record<string, unknown>;

import { isCanonicalPairCode, pairPath, receiverApiPath, safeEventUrl } from "/request-boundaries.js";

import { notificationPermissionState } from "/notification-state.js";

const key = "qr-scan-web-receiver";
const preferencesKey = "qr-scan-web-receiver-preferences";
const messages = {
  ja: {
    peerForegroundNotification: "連携した端末から読み取り結果が届きました。",
    peerResultLabel: "送信する結果", peerInboxEmpty: "まだ受信はありません。",
    peerRefreshed: "端末一覧を更新しました。", peerRemoved: "この端末との連携を解除しました。", peerNotificationUnsupported: "このブラウザでは背景通知を利用できません。受信箱を開いて受信してください。", peerNotificationDenied: "通知が許可されていません。ブラウザのサイト設定で許可してから再試行してください。", peerNotificationUnavailable: "背景通知はまだ設定されていません。受信箱を開いて受信してください。", peerTitle: "連携した端末", peerAdd: "端末を追加", peerRefresh: "更新", peerCodeLabel: "別の端末のコード", peerClaim: "コードを入力", peerConfirm: "フレーズを確認して連携", peerTargets: "送信先", peerSend: "選んだ端末へ送信", peerReceived: "端末からの受信", peerEmpty: "まだ端末はありません。追加するか、別の端末のコードを入力してください。", peerPending: "処理しています…", peerWaiting: "両方の端末で名前とフレーズを確認してください。コードは5分で失効します。", peerPaired: "連携しました。送信先を選べます。", peerFailed: "完了できませんでした。接続とコードの期限を確認して、もう一度試してください。", peerSent: "選んだ端末の受信箱へ送りました。", peerPartial: "一部の端末に送れませんでした。選択を変えずに再送できます。", peerNeedTarget: "結果と送信先を選んでください。", peerRemove: "解除", peerRemoveConfirm: "この端末との連携を解除しますか？", peerOffline: "接続できません。受信は接続後に再開します。", peerOneResult: "先頭の読み取り結果を送信します。", peerNotifications: "通知を有効にしました。", peerNotificationFailed: "通知を準備できませんでした。ブラウザの許可と対応状況を確認してください。",
    devicesEyebrow: "連携先", devicesTitle: "デバイス", devicesBody: "直接連携した端末を追加・解除できます。", thisPcLabel: "このPC", thisBrowser: "このブラウザ", connectedDevices: "接続中のデバイス", noDevices: "連携すると、ここにスマホの名前が表示されます。", mobileConnected: "連携中のスマホ: {{mobile}}。通知と受信箱はこのページでまとめて管理します。", mobileConnector: "連携中のスマホ: {{mobile}}。Chrome拡張もこのPCの高速通知用に接続されています。", fastNotificationKicker: "Chrome拡張", fastNotificationTitle: "高速通知", connectorNone: "Chrome拡張を入れると、このPCへの高速通知に使えます。受信箱は増えません。", connectorFound: "Chrome拡張を検出しました。接続すると、追加の連携コードなしで高速通知を使えます。", connectorConnected: "Chrome拡張が高速通知コネクタとして接続済みです。通知を押すと、URLは直接開き、文字列はこの受信箱を開きます。", connectorConnecting: "Chrome拡張を接続しています…", connectorConnect: "Chrome拡張を接続", connectorDisconnect: "Chrome拡張を解除",
    scanCopyPending: "コピーしています…",
    navScan: "読み取る", scanTitle: "QRコードを読み取る", scanPrivacy: "画像と映像はこの端末内で読み取ります。結果は自動送信しません。", scanPreview: "カメラプレビュー", scanStart: "カメラで読み取る", scanStop: "停止", scanImage: "画像を選ぶ", scanPending: "カメラの許可を待っています…", scanReading: "読み取り中…", scanImagePending: "画像を読み取っています…", scanFound: "読み取りました。次のコードはカメラを再開するか画像を選んでください。", scanEmpty: "QRコードが見つかりません。コード全体が写った画像を選んでください。", scanDenied: "カメラが許可されませんでした。ブラウザ設定で許可するか画像を選んでください。", scanUnavailable: "カメラを使用できません。画像を選んで読み取れます。", scanFailure: "読み取れませんでした。別の画像またはカメラで試してください。", scanStopped: "読み取りを停止しました。", scanCopyFailed: "コピーできませんでした。結果の文字列を選択してコピーしてください。", scanImageSize: "20MB以下の画像を選んでください。",
    navInbox: "受信箱", navDevices: "デバイス", navSettings: "設定", navMenu: "メインメニュー", railNote: "スマホで読み取った内容を、このPCで安全に開けます。", progressLabel: "セットアップの進行状況", notificationForeground: "スマホから新しい読み取り結果が届きました。",
    setupEyebrow: "PCを準備する", setupTitle: "このPCをセットアップ", setupBody: "スマホで読み取ったリンクや文字列を、このPCで受け取れます。", setupCardKicker: "最初のステップ", setupCardTitle: "スマホを連携する", setupCardBody: "PCに表示するコードをスマホアプリへ入力し、両方の画面で確認します。", setupStart: "スマホを連携する", pairPreparing: "連携コードを準備しています…", stepPrepare: "PCを準備", stepCode: "コード入力", stepConfirm: "両方で確認", stepReady: "受信開始",
    pairCodeEyebrow: "スマホで入力するコード", pairCodeKicker: "スマホで入力してください", pairCodeTitle: "スマホアプリを開いてコードを入力", pairCodeBody: "入力後、この画面に確認フレーズが表示されます。", pairPhraseLabel: "確認フレーズ", pairConfirm: "このPCで確認する", pairRestart: "別のコードを作る", pairWaiting: "スマホアプリでコードを入力してください。", pairClaimed: "がコードを入力しました。確認フレーズを見比べてから確認してください。", pairComplete: "連携が完了しました。", pairExpired: "連携コードの有効期限が切れました。もう一度作成してください。", pairRevoked: "この連携は解除されました。もう一度連携してください。", pairExpiry: "残り {{time}}",
    inboxEyebrow: "PC連携", inboxTitle: "受信箱", inboxBody: "スマホから届いた内容を、ここで確認して開けます。", notificationEnable: "Web通知を有効にする", notificationEnabled: "Web通知は有効です", notificationReady: "このブラウザに届くようになりました。", notificationPreparing: "通知を準備しています…", notificationNeedPair: "先にスマホと連携してください。", notificationUnsupported: "このブラウザはWeb通知に対応していません。", notificationDenied: "通知は許可されませんでした。ブラウザ設定から許可できます。", notificationUnknown: "通知の状態を確認できませんでした。ページを再読み込みしてください。", pushUnavailable: "Web通知はまだ準備中です。管理者が通知設定を完了した後、もう一度試してください。", recentTitle: "最近の受信", connectionChecking: "接続を確認中", connectionNone: "未接続", connectionActive: "接続中 {{count}}台", emptyKicker: "準備完了", emptyTitle: "まだ受信はありません", emptyBody: "スマホでQRコード、バーコード、URL文字列を読み取るとここに届きます。", eventUrl: "リンク", eventText: "文字列", copy: "コピー", copied: "コピーしました", open: "開く",
    settingsEyebrow: "このブラウザ", settingsTitle: "設定", settingsBody: "表示と言語の設定はこの端末だけに保存されます。", appearanceTitle: "外観", appearanceBody: "画面の明るさを選べます。", themeSystem: "システム", themeLight: "ライト", themeDark: "ダーク", languageTitle: "言語", languageBody: "表示する言語を選べます。", notificationTitle: "通知", notificationBody: "Webを閉じていても、スマホからの受信を通知できます。", privacyTitle: "連携とプライバシー", privacyBody: "リンクは自動で開きません。受信内容は未読のまま10分で消えます。", disconnectPc: "このPCとの連携を解除", revokeNone: "解除する連携はありません。", revokeDone: "このPCとの連携を解除しました。", revokeConfirm: "このPCとスマホの連携を解除しますか？",
    genericError: "通信に失敗しました。", rateLimited: "試行回数が多すぎます。少し待ってから試してください。", expired: "連携コードの有効期限が切れました。", unauthorized: "連携情報を確認できませんでした。", alreadyClaimed: "このコードは別のスマホで入力済みです。", invalidSubscription: "このブラウザでは通知を登録できませんでした。", linkExpired: "Chrome拡張の接続時間が切れました。もう一度試してください。", connectorFailure: "Chrome拡張を接続できませんでした。拡張を再読み込みしてから、もう一度接続してください。"
  },
  en: {
    peerForegroundNotification: "A scan result arrived from a linked device.",
    peerResultLabel: "Result to send", peerInboxEmpty: "Nothing received yet.",
    peerRefreshed: "Device list refreshed.", peerRemoved: "Device disconnected.", peerNotificationUnsupported: "Background notifications are unavailable in this browser. Keep the inbox open to receive.", peerNotificationDenied: "Notifications are not allowed. Allow them in browser site settings, then retry.", peerNotificationUnavailable: "Background notifications are not configured yet. Keep the inbox open to receive.", peerTitle: "Linked devices", peerAdd: "Add a device", peerRefresh: "Refresh", peerCodeLabel: "Code from another device", peerClaim: "Enter code", peerConfirm: "Confirm phrase and link", peerTargets: "Send to", peerSend: "Send to selected devices", peerReceived: "Received from devices", peerEmpty: "No devices yet. Add one or enter a code from another device.", peerPending: "Working…", peerWaiting: "Compare device names and the phrase on both screens. The code expires after five minutes.", peerPaired: "Linked. You can select destinations.", peerFailed: "Could not finish. Check your connection and code expiry, then try again.", peerSent: "Sent to the selected inboxes.", peerPartial: "Some deliveries failed. Retry without changing the selection.", peerNeedTarget: "Choose a result and at least one destination.", peerRemove: "Disconnect", peerRemoveConfirm: "Disconnect this device?", peerOffline: "Offline. Receiving resumes after reconnecting.", peerOneResult: "The first scan result will be sent.", peerNotifications: "Notifications enabled.", peerNotificationFailed: "Could not prepare notifications. Check browser permission and support.",
    devicesEyebrow: "Connections", devicesTitle: "Devices", devicesBody: "Add or disconnect directly linked devices.", thisPcLabel: "This PC", thisBrowser: "This browser", connectedDevices: "Connected devices", noDevices: "A linked phone will appear here.", mobileConnected: "Linked phone: {{mobile}}. Manage notifications and the inbox on this page.", mobileConnector: "Linked phone: {{mobile}}. Chrome extension fast notifications are also connected.", fastNotificationKicker: "Chrome extension", fastNotificationTitle: "Fast notifications", connectorNone: "Install the Chrome extension to use fast notifications on this PC. It does not create another inbox.", connectorFound: "Chrome extension found. Connect it to use fast notifications without another link code.", connectorConnected: "The Chrome extension is connected for fast notifications. URLs open directly; text opens this inbox.", connectorConnecting: "Connecting the Chrome extension…", connectorConnect: "Connect Chrome extension", connectorDisconnect: "Disconnect Chrome extension",
    scanCopyPending: "Copying…",
    navScan: "Scan", scanTitle: "Scan a QR code", scanPrivacy: "Images and video are decoded on this device. Results are not sent automatically.", scanPreview: "Camera preview", scanStart: "Scan with camera", scanStop: "Stop", scanImage: "Choose image", scanPending: "Waiting for camera permission…", scanReading: "Scanning…", scanImagePending: "Reading image…", scanFound: "Decoded. Restart the camera or choose an image for the next code.", scanEmpty: "No QR code found. Choose an image showing the whole code.", scanDenied: "Camera permission was denied. Allow it in browser settings or choose an image.", scanUnavailable: "Camera unavailable. Choose an image to scan instead.", scanFailure: "Could not decode. Try another image or the camera.", scanStopped: "Scanning stopped.", scanCopyFailed: "Could not copy. Select the result text and copy it.", scanImageSize: "Choose an image no larger than 20 MB.",
    navInbox: "Inbox", navDevices: "Devices", navSettings: "Settings", navMenu: "Main menu", railNote: "Open content scanned on your phone safely on this PC.", progressLabel: "Setup progress", notificationForeground: "A new scan result arrived from your phone.",
    setupEyebrow: "Prepare this PC", setupTitle: "Set up this PC", setupBody: "Receive links and text scanned on your phone here.", setupCardKicker: "First step", setupCardTitle: "Link your phone", setupCardBody: "Enter the code shown here in the phone app, then confirm it on both screens.", setupStart: "Link your phone", pairPreparing: "Preparing link code…", stepPrepare: "Prepare PC", stepCode: "Enter code", stepConfirm: "Confirm both", stepReady: "Start receiving",
    pairCodeEyebrow: "Enter this code on your phone", pairCodeKicker: "Use the phone app", pairCodeTitle: "Open the app and enter the code", pairCodeBody: "A confirmation phrase appears here after the code is entered.", pairPhraseLabel: "Confirmation phrase", pairConfirm: "Confirm on this PC", pairRestart: "Create another code", pairWaiting: "Enter the code in the phone app.", pairClaimed: " entered the code. Compare the confirmation phrase before confirming.", pairComplete: "Linking is complete.", pairExpired: "The link code expired. Create a new one.", pairRevoked: "This link was removed. Link again.", pairExpiry: "{{time}} remaining",
    inboxEyebrow: "PC link", inboxTitle: "Inbox", inboxBody: "Review and open content delivered from your phone.", notificationEnable: "Enable web notifications", notificationEnabled: "Web notifications enabled", notificationReady: "This browser can now receive notifications.", notificationPreparing: "Preparing notifications…", notificationNeedPair: "Link a phone first.", notificationUnsupported: "This browser does not support web notifications.", notificationDenied: "Notifications were not allowed. You can allow them in your browser settings.", notificationUnknown: "Could not check notification status. Reload this page.", pushUnavailable: "Web notifications are not ready yet. Ask the administrator to finish notification setup, then try again.", recentTitle: "Recent deliveries", connectionChecking: "Checking connection", connectionNone: "Not connected", connectionActive: "{{count}} connected", emptyKicker: "Ready", emptyTitle: "Nothing received yet", emptyBody: "QR codes, barcodes, and URL text scanned on the phone arrive here.", eventUrl: "Link", eventText: "Text", copy: "Copy", copied: "Copied", open: "Open",
    settingsEyebrow: "This browser", settingsTitle: "Settings", settingsBody: "Appearance and language are saved only in this browser.", appearanceTitle: "Appearance", appearanceBody: "Choose how the interface looks.", themeSystem: "System", themeLight: "Light", themeDark: "Dark", languageTitle: "Language", languageBody: "Choose the interface language.", notificationTitle: "Notifications", notificationBody: "Get notified even when this web page is closed.", privacyTitle: "Link and privacy", privacyBody: "Links never open automatically. Unread content expires after ten minutes.", disconnectPc: "Disconnect this PC", revokeNone: "There is no link to remove.", revokeDone: "This PC was disconnected.", revokeConfirm: "Disconnect this PC and phone?",
    genericError: "Could not connect.", rateLimited: "Too many attempts. Wait a moment and try again.", expired: "The link code expired.", unauthorized: "Could not verify link information.", alreadyClaimed: "Another phone has already entered this code.", invalidSubscription: "Could not register notifications in this browser.", linkExpired: "The Chrome extension connection expired. Connect it again.", connectorFailure: "Could not connect the Chrome extension. Reload the extension and try again."
  }
};

const state: ReceiverState = {
  pairing: false, credential: loadCredential() as ReceiverState["credential"], socket: null, poll: null, events: new Map(), extensionId: null, connector: null, connectorError: "", pendingAcks: new Map(),
  preferences: loadPreferences(), activeView: "inbox", notification: { enabled: false, statusKey: "", status: "", isError: false, supported: true }
};
const $ = <S extends string>(selector: S) => document.querySelector(selector)! as S extends "#event-template" ? HTMLTemplateElement : S extends "#confirm-web" | "#notification-button" | "#settings-notification-button" ? HTMLButtonElement : HTMLElement;
const interpolate = (value: string, fields: Fields = {}) => value.replace(/{{(\w+)}}/g, (_, field) => String(fields[field] ?? ""));
const t = (name: string, fields?: Fields) => interpolate(messages[state.preferences.locale][name as keyof typeof messages.ja] ?? name, fields);

document.querySelectorAll<HTMLElement>(".nav-item").forEach((button) => button.addEventListener("click", () => showView(button.dataset.view)));
$("#start-pairing").addEventListener("click", startPairing);
$("#restart-pairing").addEventListener("click", startPairing);
$("#confirm-web").addEventListener("click", () => confirmPair("web"));
$("#notification-button").addEventListener("click", requestNotifications);
$("#settings-notification-button").addEventListener("click", requestNotifications);
$("#disconnect-web").addEventListener("click", revokePair);
$("#connect-extension").addEventListener("click", connectExtension);
$("#disconnect-extension").addEventListener("click", disconnectExtension);
document.querySelectorAll<HTMLElement>("[data-theme-choice]").forEach((button) => button.addEventListener("click", () => updatePreferences({ theme: button.dataset.themeChoice as Theme })));
document.querySelectorAll<HTMLElement>("[data-locale-choice]").forEach((button) => button.addEventListener("click", () => updatePreferences({ locale: button.dataset.localeChoice as Locale })));
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (state.preferences.theme === "system") applyPreferences(); });
window.addEventListener("message", receiveExtensionBridge);
window.postMessage({ source: "qr-scan-web", type: "page-ready" }, location.origin);

const scanner = createScanner({ t });
const peers = createPeerClient({ t, results: () => scanner.results(), browserLabel });
scanner.subscribeResults(() => peers.refreshSend());
applyPreferences();
if (state.credential) resumePairing(); else renderUnpaired();

function showView(name: unknown) {
  if (name !== "scan") scanner.stop();
  state.activeView = name;
  document.querySelectorAll<HTMLElement>(".view").forEach((view) => { view.hidden = view.id !== `${name}-view`; });
  document.querySelectorAll<HTMLElement>(".nav-item").forEach((button) => {
    const active = button.dataset.view === name;
    button.classList.toggle("active", active);
    button.setAttribute("aria-current", active ? "page" : "false");
  });
}

function applyPreferences() {
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = state.preferences.theme === "system" ? (systemDark ? "dark" : "light") : state.preferences.theme;
  document.documentElement.dataset.theme = theme;
  document.documentElement.lang = state.preferences.locale;
  document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')!.content = theme;
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((element) => { element.textContent = t(element.dataset.i18n!); });
  document.querySelectorAll<HTMLElement>("[data-i18n-aria]").forEach((element) => { element.setAttribute("aria-label", t(element.dataset.i18nAria!)); });
  document.querySelectorAll<HTMLElement>("[data-theme-choice]").forEach((button) => {
    const selected = button.dataset.themeChoice === state.preferences.theme;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  document.querySelectorAll<HTMLElement>("[data-locale-choice]").forEach((button) => {
    const selected = button.dataset.localeChoice === state.preferences.locale;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  $("#this-pc-name").textContent = t("thisBrowser");
  if (state.credential?.status === "paired") { renderInbox(); renderConnector(); } else if (state.credential) renderPairing(); else renderUnpaired();
  renderPairingPending();
  renderNotificationControls();
  state.events.forEach((event) => refreshEventCopy(event));
  scanner.refresh();
  peers.refreshCopy();
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content = getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim();
}

function updatePreferences(next: Partial<Preferences>) {
  state.preferences = { ...state.preferences, ...next };
  localStorage.setItem(preferencesKey, JSON.stringify(state.preferences));
  applyPreferences();
}

function renderPairingPending() {
  for (const [selector, label] of [["#start-pairing", "setupStart"], ["#restart-pairing", "pairRestart"]]) {
    const button = document.querySelector<HTMLButtonElement>(selector)!;
    button.disabled = state.pairing;
    button.setAttribute("aria-busy", String(state.pairing));
    button.textContent = t(state.pairing ? "pairPreparing" : label);
  }
}

async function startPairing() {
  if (state.pairing) return;
  state.pairing = true;
  renderPairingPending();
  closeConnection();
  state.events.clear(); $("#event-list").replaceChildren();
  try {
    const pair = await api("/api/v1/pairs", { method: "POST", body: { label: browserLabel() } }) as Fields;
    if (!isCanonicalPairCode(pair.code)) throw new Error(t("unauthorized"));
    state.credential = { ...pair, role: "web" };
    sessionStorage.setItem(key, JSON.stringify(state.credential));
    renderPairing();
    await refreshPairing();
  } catch (error) { renderUnpaired(messageFor(error), true); }
  finally { state.pairing = false; renderPairingPending(); }
}

async function resumePairing() { renderPairing(); await refreshPairing(); }

async function refreshPairing() {
  if (!state.credential) return;
  try {
    const detail = await api(pairPath(state.credential.code, "status"), { headers: authHeaders() }) as Fields;
    const credential = { ...state.credential, ...detail };
    if (!isCanonicalPairCode(credential.code)) return renderUnpaired(t("unauthorized"), true);
    state.credential = credential;
    if (detail.status === "paired") {
      localStorage.setItem(key, JSON.stringify(state.credential));
      sessionStorage.removeItem(key);
      renderInbox();
      // A failed peer refresh must not disconnect the existing receiver.
      void peers.adopt(credential.code).catch(() => {});
      await Promise.all([loadEvents(), syncConnector(), refreshWebPushStatus()]);
      openSocket();
      return;
    }
    if (detail.status === "expired") return renderUnpaired(t("pairExpired"), true);
    if (detail.status === "revoked") return renderUnpaired(t("pairRevoked"), true);
    renderPairing();
    state.poll = window.setTimeout(refreshPairing, 1800);
  } catch (error) { setPairStatus(messageFor(error), true); }
}

async function confirmPair(role: string) {
  if (!state.credential) return;
  try {
    const response = await api(pairPath(state.credential.code, "confirm"), { method: "POST", body: { role, token: state.credential.token } }) as { status?: unknown };
    setPairStatus(response.status === "paired" ? t("pairComplete") : t("pairWaiting"));
    $("#confirm-web").disabled = true;
    await refreshPairing();
  } catch (error) { setPairStatus(messageFor(error), true); }
}

async function loadEvents() {
  if (!state.credential) return;
  const data = await api(`${pairPath(state.credential.code, "events")}?receiver=${encodeURIComponent(state.credential.receiverId as Parameters<typeof encodeURIComponent>[0])}`, { headers: authHeaders() }) as { events: unknown };
  await Promise.all((data.events as EventFields[]).map(async (event) => { addEvent(event); await acknowledgeEvent(event.id, event.expiresAt); }));
}

function openSocket() {
  if (!state.credential || state.socket) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${location.host}${pairPath(state.credential.code, "ws")}`);
  state.socket = socket;
  socket.addEventListener("message", (message: MessageEvent<unknown>) => {
    const data = JSON.parse(message.data as string) as { type?: unknown; event?: unknown; mobileLabel?: unknown; by?: unknown };
    if (data.type === "handoff") void receiveHandoff(data.event);
    if (data.type === "claimed") {
      state.credential = { ...state.credential, peerLabel: data.mobileLabel };
      renderPairing();
      setPairStatus(`${data.mobileLabel}${t("pairClaimed")}`);
      $("#confirm-web").disabled = false;
    }
    if (data.type === "paired") void refreshPairing();
    if (data.type === "revoked") renderUnpaired(`${data.by} ${t("pairRevoked")}`, true);
  });
  socket.addEventListener("open", () => { void loadEvents(); });
  socket.addEventListener("close", () => { state.socket = null; if (state.credential?.status === "paired") window.setTimeout(openSocket, 2000); });
}

function closeConnection() { if (state.poll) window.clearTimeout(state.poll); state.poll = null; state.socket?.close(); state.socket = null; }

function renderUnpaired(message = "", isError = false) {
  closeConnection();
  state.events.clear(); $("#event-list").replaceChildren(); $("#empty-inbox").hidden = false;
  state.credential = null;
  state.connector = null;
  for (const pending of state.pendingAcks.values()) window.clearTimeout(pending.timer);
  state.pendingAcks.clear();
  sessionStorage.removeItem(key);
  localStorage.removeItem(key);
  state.notification = { enabled: false, statusKey: "", status: "", isError: false, supported: true };
  $("#unpaired-panel").hidden = false;
  $("#pairing-panel").hidden = true;
  $("#inbox-panel").hidden = true;
  $("#connector-panel").hidden = true;
  $("#inbox-description").textContent = message || t("setupBody");
  $("#inbox-description").classList.toggle("is-error", isError);
  renderDeviceSummary();
  renderNotificationControls();
}

function renderPairing() {
  if (!state.credential) return;
  $("#unpaired-panel").hidden = true;
  $("#pairing-panel").hidden = false;
  $("#inbox-panel").hidden = true;
  $("#pair-code").textContent = formatPairCode(state.credential.code) as string;
  $("#pair-phrase").textContent = state.credential.phrase as string;
  $("#pair-expiry").textContent = t("pairExpiry", { time: remainingTime(state.credential.expiresAt) });
  const claimed = Boolean(state.credential.peerLabel);
  $("#confirmation-panel").hidden = !claimed;
  $("#pair-progress-step").textContent = claimed ? "3" : "2";
  $("#pairing-eyebrow").textContent = claimed ? t("pairPhraseLabel") : t("pairCodeEyebrow");
  $("#pairing-card-kicker").textContent = claimed ? t("pairPhraseLabel") : t("pairCodeKicker");
  $("#pairing-title").textContent = claimed ? t("pairPhraseLabel") : t("pairCodeTitle");
  $("#pairing-instruction").textContent = claimed ? `${state.credential.peerLabel}${t("pairClaimed")}` : t("pairCodeBody");
  $("#confirm-web").hidden = !claimed;
  $("#confirm-web").disabled = !claimed || Boolean(state.credential.selfConfirmed);
  $("#restart-pairing").hidden = claimed;
  setPairStatus(claimed ? `${state.credential.peerLabel}${t("pairClaimed")}` : t("pairWaiting"));
}

function renderInbox() {
  $("#unpaired-panel").hidden = true;
  $("#pairing-panel").hidden = true;
  $("#inbox-panel").hidden = false;
  $("#connector-panel").hidden = false;
  renderDeviceSummary();
  renderConnector();
}

function renderDeviceSummary() {
  const paired = state.credential?.status === "paired";
  if (!paired) {
    $("#connection-state").textContent = t("connectionNone");
    $("#connection-state-detail").textContent = t("connectionNone");
    $("#device-count").textContent = state.preferences.locale === "ja" ? "0台" : "0";
    $("#device-details").textContent = t("noDevices");
    return;
  }
  const mobile = state.credential?.peerLabel ?? (state.preferences.locale === "ja" ? "スマホ" : "Phone");
  const connectorCount = state.connector ? 1 : 0;
  const count = 1 + connectorCount;
  const connected = t("connectionActive", { count });
  $("#connection-state").textContent = connected;
  $("#connection-state-detail").textContent = connected;
  $("#device-count").textContent = state.preferences.locale === "ja" ? `${count}台` : String(count);
  $("#device-details").textContent = state.connector ? t("mobileConnector", { mobile }) : t("mobileConnected", { mobile });
}

function renderConnector() {
  renderDeviceSummary();
  const connect = $("#connect-extension");
  const disconnect = $("#disconnect-extension");
  if (state.connector) {
    $("#connector-description").textContent = t("connectorConnected");
    connect.hidden = true; disconnect.hidden = false;
    return;
  }
  if (state.connectorError) {
    $("#connector-description").textContent = state.connectorError as string;
    connect.hidden = false; disconnect.hidden = true;
    return;
  }
  if (state.extensionId) {
    $("#connector-description").textContent = t("connectorFound");
    connect.hidden = false;
  } else {
    $("#connector-description").textContent = t("connectorNone");
    connect.hidden = true;
  }
  disconnect.hidden = true;
}

function addEvent(event: EventFields) {
  if (state.events.has(event.id)) return false;
  state.events.set(event.id, event);
  const fragment = $("#event-template").content.cloneNode(true) as DocumentFragment;
  const item = fragment.querySelector<HTMLElement>(".event")!;
  item.dataset.eventId = event.id as string;
  fragment.querySelector<HTMLElement>(".event-host")!.textContent = (event.host ?? t("eventText")) as string;
  fragment.querySelector<HTMLElement>(".event-value")!.textContent = event.data as string;
  fragment.querySelector<HTMLElement>(".event-time")!.textContent = new Intl.DateTimeFormat(state.preferences.locale === "ja" ? "ja-JP" : "en-US", { dateStyle: "medium", timeStyle: "short" }).format(new Date(event.createdAt as string | number));
  const open = fragment.querySelector<HTMLElement>(".open-event")!;
  open.textContent = t("open");
  const openUrl = safeEventUrl(event.openUrl);
  if (openUrl) open.addEventListener("click", () => window.open(openUrl, "_blank", "noopener,noreferrer")); else open.remove();
  const copy = fragment.querySelector<HTMLElement>(".copy-event")!;
  copy.textContent = t("copy");
  copy.addEventListener("click", async () => { await navigator.clipboard.writeText(event.data as string); copy.textContent = t("copied"); });
  fragment.querySelector<HTMLElement>(".event-kind")!.textContent = event.openUrl ? t("eventUrl") : t("eventText");
  $("#event-list").prepend(fragment);
  $("#empty-inbox").hidden = state.events.size !== 0;
  return true;
}

function refreshEventCopy(event: EventFields) {
  const item = document.querySelector(`[data-event-id="${CSS.escape(event.id as string)}"]`);
  if (!item) return;
  item.querySelector<HTMLElement>(".event-kind")!.textContent = event.openUrl ? t("eventUrl") : t("eventText");
  item.querySelector<HTMLElement>(".event-time")!.textContent = new Intl.DateTimeFormat(state.preferences.locale === "ja" ? "ja-JP" : "en-US", { dateStyle: "medium", timeStyle: "short" }).format(new Date(event.createdAt as string | number));
  const copy = item.querySelector(".copy-event"); if (copy) copy.textContent = t("copy");
  const open = item.querySelector(".open-event"); if (open) open.textContent = t("open");
}

function showForegroundNotification(event: EventFields) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try { new Notification("QR Scan", { body: t("notificationForeground"), tag: `qr-scan-handoff:${event.id}`, renotify: false } as NotificationOptions); } catch { /* Inbox is the visible fallback. */ }
}

async function receiveHandoff(event: unknown) { if (!(event as EventFields | null | undefined)?.id) return; if (addEvent(event as EventFields)) showForegroundNotification(event as EventFields); await acknowledgeEvent((event as EventFields).id, (event as EventFields).expiresAt); }

async function acknowledgeEvent(eventId: unknown, expiresAt: unknown = Date.now() + 10 * 60 * 1000) {
  if (!state.credential || typeof eventId !== "string" || !eventId) return;
  try {
    await api(pairPath(state.credential.code, "ack"), { method: "POST", body: { eventId } });
    const pending = state.pendingAcks.get(eventId); if (pending) window.clearTimeout(pending.timer); state.pendingAcks.delete(eventId);
  } catch { scheduleAckRetry(eventId, expiresAt); }
}

function scheduleAckRetry(eventId: unknown, expiresAt: unknown) {
  if (!state.credential || state.pendingAcks.has(eventId)) return;
  const expiresAtMs = typeof expiresAt === "number" && expiresAt > Date.now() ? expiresAt : Date.now() + 10 * 60 * 1000;
  const retry = () => {
    const pending = state.pendingAcks.get(eventId); if (!pending || !state.credential) return;
    if (Date.now() >= pending.expiresAt) return state.pendingAcks.delete(eventId);
    pending.attempt += 1; void acknowledgeEvent(eventId, pending.expiresAt);
    if (state.pendingAcks.has(eventId)) pending.timer = window.setTimeout(retry, Math.min(30_000, 1_000 * 2 ** pending.attempt));
  };
  state.pendingAcks.set(eventId, { attempt: 0, expiresAt: expiresAtMs, timer: window.setTimeout(retry, 1_000) });
}

async function requestNotifications() {
  if (!state.credential) return setNotificationStatusKey("notificationNeedPair", true);
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return setNotificationStatusKey("notificationUnsupported", true);
  const buttons = [$("#notification-button"), $("#settings-notification-button")];
  buttons.forEach((button) => { button.disabled = true; });
  setNotificationStatusKey("notificationPreparing");
  try {
    const permission = await Notification.requestPermission();
    const permissionState = notificationPermissionState(permission);
    if (!permissionState.continueSetup) return setNotificationStatusKey(permissionState.statusKey, permissionState.isError);
    const registration = await navigator.serviceWorker.register("/service-worker.js", { scope: "/" });
    const { publicKey } = await api("/api/v1/vapid-public-key") as { publicKey?: unknown };
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToUint8Array(publicKey) });
    await api(pairPath(state.credential.code, "push-subscriptions"), { method: "POST", body: { subscription: subscription.toJSON() } });
    state.notification.enabled = true;
    state.notification.statusKey = "notificationReady";
    state.notification.status = "";
    state.notification.isError = false;
    renderNotificationControls();
  } catch (error) { setNotificationStatus(messageFor(error), true); } finally { buttons.forEach((button) => { button.disabled = false; }); }
}

async function refreshWebPushStatus() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    state.notification.supported = false;
    state.notification.enabled = false;
    state.notification.statusKey = "notificationUnsupported";
    state.notification.status = "";
    state.notification.isError = true;
    renderNotificationControls();
    return setNotificationStatusKey("notificationUnsupported", true);
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    registration?.active?.postMessage({ type: "retry-handoff-acks" });
    const subscription = await registration?.pushManager.getSubscription();
    state.notification.supported = true;
    state.notification.enabled = Boolean(subscription && Notification.permission === "granted");
    state.notification.statusKey = state.notification.enabled ? "notificationReady" : "";
    state.notification.status = "";
    state.notification.isError = false;
    renderNotificationControls();
  } catch { setNotificationStatusKey("notificationUnknown", true); }
}

function receiveExtensionBridge(event: MessageEvent<unknown>) {
  if (event.source !== window || event.origin !== location.origin || !event.data || (event.data as { source?: unknown }).source !== "qr-scan-extension") return;
  if ((event.data as { type?: unknown }).type === "ready") {
    if (!/^[a-p]{32}$/.test(((event.data as { extensionId?: unknown }).extensionId ?? "") as string)) return;
    state.extensionId = (event.data as { extensionId?: unknown }).extensionId; state.connectorError = ""; renderConnector(); return;
  }
  if ((event.data as { type?: unknown }).type === "connector-result") {
    if ((event.data as { ok?: unknown }).ok) { state.connectorError = ""; $("#connector-description").textContent = t("connectorConnecting"); window.setTimeout(() => { void syncConnector(); }, 250); }
    else { state.connectorError = extensionMessage((event.data as { error?: unknown }).error); renderConnector(); }
  }
}

async function syncConnector() { if (!state.credential) return; const data = await api(pairPath(state.credential.code, "connector-status")) as { connector?: unknown }; state.connector = data.connector as ReceiverState["connector"]; renderConnector(); }
async function connectExtension() {
  if (!state.credential || !state.extensionId) return;
  try {
    state.connectorError = "";
    const link = await api(pairPath(state.credential.code, "connector-link"), { method: "POST", body: { extensionId: state.extensionId } }) as { token?: unknown };
    window.postMessage({ source: "qr-scan-web", type: "connector-link", token: link.token, extensionId: state.extensionId }, location.origin);
    $("#connector-description").textContent = t("connectorConnecting"); window.setTimeout(() => { void syncConnector(); }, 2_000);
  } catch (error) { state.connectorError = extensionMessage(error instanceof Error ? error.message : "request_failed"); renderConnector(); }
}
async function disconnectExtension() { if (!state.credential || !state.connector?.extensionId) return; try { await api(pairPath(state.credential.code, "connector-disconnect"), { method: "POST", body: { extensionId: state.connector.extensionId } }); state.connector = null; renderConnector(); } catch (error) { setPairStatus(messageFor(error), true); } }
async function revokePair() {
  if (!state.credential || state.credential.status !== "paired") return renderUnpaired(t("revokeNone"), true);
  if (!window.confirm(t("revokeConfirm"))) return;
  try { await api(pairPath(state.credential.code, "revoke"), { method: "POST", body: {} }); renderUnpaired(t("revokeDone")); showView("inbox"); }
  catch (error) { setNotificationStatus(messageFor(error), true); }
}

function setPairStatus(message: string, isError = false) { const target = $("#pair-status"); target.textContent = message; target.classList.toggle("is-error", isError); }
function renderNotificationControls() {
  const buttons = [$("#notification-button"), $("#settings-notification-button")];
  buttons.forEach((button) => {
    button.hidden = !state.notification.supported;
    button.textContent = state.notification.enabled ? t("notificationEnabled") : t("notificationEnable");
  });
  const message = state.notification.statusKey ? t(state.notification.statusKey) : state.notification.status;
  [$("#notification-status"), $("#settings-notification-status")].forEach((target) => { target.textContent = message; target.classList.toggle("is-error", state.notification.isError); });
}
function setNotificationStatusKey(statusKey: string, isError = false) { state.notification.statusKey = statusKey; state.notification.status = ""; state.notification.isError = isError; renderNotificationControls(); }
function setNotificationStatus(message: string, isError = false) { state.notification.statusKey = ""; state.notification.status = message; state.notification.isError = isError; renderNotificationControls(); }
function authHeaders() { return { "X-QR-Role": "web" }; }
function loadCredential(): unknown {
  try {
    const credential: unknown = JSON.parse(localStorage.getItem(key) ?? sessionStorage.getItem(key) ?? "null");
    if (!credential || typeof credential !== "object" || !isCanonicalPairCode((credential as CredentialFields).code)) throw new Error("Invalid stored credential");
    return credential;
  } catch { localStorage.removeItem(key); sessionStorage.removeItem(key); return null; }
}
function defaultLocale() { const locale = navigator.language.toLowerCase(); return locale === "en" || locale.startsWith("en-") ? "en" : "ja"; }
function loadPreferences(): Preferences { try { const value = JSON.parse(localStorage.getItem(preferencesKey) ?? "{}") as { theme?: unknown; locale?: unknown }; return { theme: ["system", "light", "dark"].includes(value.theme as string) ? value.theme as Theme : "system", locale: ["ja", "en"].includes(value.locale as string) ? value.locale as Locale : defaultLocale() }; } catch { return { theme: "system", locale: defaultLocale() }; } }
function browserLabel() { return navigator.userAgent.includes("Mac") ? (state.preferences.locale === "ja" ? "Mac のブラウザ" : "Mac browser") : (state.preferences.locale === "ja" ? "このブラウザ" : "This browser"); }
function formatPairCode(code: unknown) { return typeof code === "string" && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code; }
function remainingTime(expiresAt: unknown) { const seconds = Math.max(0, Math.ceil((new Date(expiresAt as string | number).getTime() - Date.now()) / 1000)); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`; }
function base64UrlToUint8Array(value: unknown) { const padded = (value as string) + "=".repeat((4 - (value as { length: number }).length % 4) % 4); const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(binary, (character) => character.charCodeAt(0)); }
async function api(path: string, options: ApiOptions = {}): Promise<unknown> { const response = await fetch(receiverApiPath(path), { ...options, headers: { "content-type": "application/json", ...(options.headers ?? {}) }, body: options.body ? JSON.stringify(options.body) : undefined }); const data: unknown = await response.json().catch(() => ({})); if (!response.ok) throw new Error(apiMessage((data as { error?: unknown }).error) as string); return data; }
function apiMessage(code: unknown): unknown { return ({ rate_limited: t("rateLimited"), expired: t("expired"), unauthorized: t("unauthorized"), already_claimed: t("alreadyClaimed"), push_unavailable: t("pushUnavailable"), invalid_subscription: t("invalidSubscription"), link_expired: t("linkExpired") })[code as "rate_limited" | "expired" | "unauthorized" | "already_claimed" | "push_unavailable" | "invalid_subscription" | "link_expired"] ?? t("genericError"); }
function extensionMessage(code: unknown): unknown { return ({ link_expired: t("linkExpired"), push_unavailable: t("notificationUnsupported"), request_failed: t("connectorFailure") })[code as "link_expired" | "push_unavailable" | "request_failed"] ?? t("connectorFailure"); }
function messageFor(error: unknown) { return error instanceof Error ? error.message : t("genericError"); }
