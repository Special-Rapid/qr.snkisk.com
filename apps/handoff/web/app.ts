import { createPeerClient } from "/peers.js";
import { createScanner } from "/scanner.js";
// 既存HTMLとown stateの型。外部JSONはunknownで受け、葉の投影は既存アクセスを記述する。
type Locale = "ja" | "en";
type Theme = "system" | "light" | "dark";
type Preferences = { theme: Theme; locale: Locale };
type CredentialFields = { code?: unknown; token?: unknown; status?: unknown; receiverId?: unknown; phrase?: unknown; expiresAt?: unknown; peerLabel?: unknown; selfConfirmed?: unknown; role?: unknown };
type PairIdentity = { code: string; receiverId: string; epoch: number };
type RevocationFeedback = "revokePending" | "revokeUnconfirmed" | "revokeDone";
type LocalRevocation = { pair: PairIdentity; awaitingResponse: boolean; unpairedEpoch: number | null };
type EventFields = { id?: unknown; host?: unknown; data?: unknown; createdAt?: unknown; openUrl?: unknown; expiresAt?: unknown };
type ConnectorFields = { extensionId?: unknown };
type PendingAck = { attempt: number; expiresAt: number; timer: number };
type ReceiverState = {
  pairing: boolean; credential: CredentialFields | null | undefined; socket: WebSocket | null; poll: number | null;
  socketRetryTimer: number | null;
  socketRetryDelay: number;
  pairingError: string;
  pairEpoch: number;
  localRevocation: LocalRevocation | null;
  revocationFeedback: RevocationFeedback | null;
  connectorRequest: number;
  connectorStatusSequence: number;
  appliedConnectorStatusSequence: number;
  events: Map<unknown, EventFields>; extensionId: unknown; connector: ConnectorFields | null | undefined; connectorError: unknown;
  pendingAcks: Map<unknown, PendingAck>; preferences: Preferences; activeView: unknown;
  notification: { enabled: boolean; statusKey: string; status: string; isError: boolean; supported: boolean };
};
type ApiOptions = Omit<RequestInit, "body"> & { body?: unknown };
type Fields = Record<string, unknown>;
type ApiError = Error & { status: number; code: unknown; siteKey?: string };
type ExtensionRuntime = {
  lastError?: unknown;
  sendMessage(id: string, message: { type: "connector.claim"; token: string; extensionId: string }, callback: (response: unknown) => void): void;
};

import { isCanonicalPairCode, pairPath, receiverApiPath, safeEventUrl } from "/request-boundaries.js";

import { notificationPermissionState } from "/notification-state.js";

const key = "qr-scan-web-receiver";
const preferencesKey = "qr-scan-web-receiver-preferences";
const messages = {
  ja: {
    scanCopyPending: "コピーしています…",
    navScan: "読み取る", scanTitle: "QRコードを読み取る", scanPrivacy: "画像と映像はこの端末内で読み取ります。結果は自動送信しません。", scanPreview: "カメラプレビュー", scanStart: "カメラで読み取る", scanStop: "停止", scanImage: "画像を選ぶ", scanPending: "カメラの許可を待っています…", scanReading: "読み取り中…", scanImagePending: "画像を読み取っています…", scanFound: "読み取りました。次のコードはカメラを再開するか画像を選んでください。", scanEmpty: "QRコードが見つかりません。コード全体が写った画像を選んでください。", scanDenied: "カメラが許可されませんでした。ブラウザ設定で許可するか画像を選んでください。", scanUnavailable: "カメラを使用できません。画像を選んで読み取れます。", scanFailure: "読み取れませんでした。別の画像またはカメラで試してください。", scanStopped: "読み取りを停止しました。", scanCopyFailed: "コピーできませんでした。結果の文字列を選択してコピーしてください。", scanImageSize: "20MB以下の画像を選んでください。",
    pairInvitationTitle: "新しいPCへの招待", pairInvitationBody: "管理者から受け取った招待コードを入力してください。", pairInvitationLabel: "招待コード", pairInvitationContinue: "続ける", pairInvitationInvalid: "招待コードを確認できませんでした。新しい招待が必要な場合は管理者に連絡してください。",
    navInbox: "受信箱", navDevices: "デバイス", navSettings: "設定", navMenu: "メインメニュー", railNote: "スマホで読み取った内容を、このPCで安全に開けます。", progressLabel: "セットアップの進行状況", notificationForeground: "スマホから新しい読み取り結果が届きました。",
    setupEyebrow: "PCを準備する", setupTitle: "このPCをセットアップ", setupBody: "スマホで読み取ったリンクや文字列を、このPCで受け取れます。", setupCardKicker: "最初のステップ", setupCardTitle: "スマホを連携する", setupCardBody: "PCに表示するコードをスマホアプリへ入力し、両方の画面で確認します。", setupStart: "スマホを連携する", pairPreparing: "連携コードを準備しています…", pairVerificationTitle: "連携の確認", pairVerificationBody: "確認を完了すると、連携コードを作成します。", pairVerificationCancel: "キャンセル", pairVerificationFailed: "連携の確認を完了できませんでした。もう一度試してください。", pairSaveFailed: "新しい連携コードを保存できませんでした。もう一度試してください。", stepPrepare: "PCを準備", stepCode: "コード入力", stepConfirm: "両方で確認", stepReady: "受信開始",
    pairCodeEyebrow: "スマホで入力するコード", pairCodeKicker: "スマホで入力してください", pairCodeTitle: "スマホアプリを開いてコードを入力", pairCodeBody: "入力後、この画面に確認フレーズが表示されます。", pairPhraseLabel: "確認フレーズ", pairConfirm: "このPCで確認する", pairRestart: "別のコードを作る", pairWaiting: "スマホアプリでコードを入力してください。", pairClaimed: "がコードを入力しました。確認フレーズを見比べてから確認してください。", pairComplete: "連携が完了しました。", pairExpired: "連携コードの有効期限が切れました。もう一度作成してください。", pairRevoked: "この連携は解除されました。もう一度連携してください。", pairExpiry: "残り {{time}}",
    inboxEyebrow: "PC連携", inboxTitle: "受信箱", inboxBody: "スマホから届いた内容を、ここで確認して開けます。", notificationEnable: "Web通知を有効にする", notificationEnabled: "Web通知は有効です", notificationReady: "このブラウザに届くようになりました。", notificationPreparing: "通知を準備しています…", notificationNeedPair: "先にスマホと連携してください。", notificationUnsupported: "このブラウザはWeb通知に対応していません。", notificationDenied: "通知は許可されませんでした。ブラウザ設定から許可できます。", notificationUnknown: "通知の状態を確認できませんでした。ページを再読み込みしてください。", pushUnavailable: "Web通知はまだ準備中です。管理者が通知設定を完了した後、もう一度試してください。", recentTitle: "最近の受信", connectionChecking: "接続を確認中", connectionNone: "未接続", connectionActive: "接続中 {{count}}台", emptyKicker: "準備完了", emptyTitle: "まだ受信はありません", emptyBody: "スマホでQRコード、バーコード、URL文字列を読み取るとここに届きます。", eventUrl: "リンク", eventText: "文字列", copy: "コピー", copied: "コピーしました", open: "開く",
    peerForegroundNotification: "連携した端末から読み取り結果が届きました。",
    peerResultLabel: "送信する結果", peerInboxEmpty: "まだ受信はありません。",
    peerRefreshed: "端末一覧を更新しました。", peerRemoved: "この端末との連携を解除しました。", peerNotificationUnsupported: "このブラウザでは背景通知を利用できません。受信箱を開いて受信してください。", peerNotificationDenied: "通知が許可されていません。ブラウザのサイト設定で許可してから再試行してください。", peerNotificationUnavailable: "背景通知はまだ設定されていません。受信箱を開いて受信してください。", peerTitle: "連携した端末", peerAdd: "端末を追加", peerRefresh: "更新", peerCodeLabel: "別の端末のコード", peerClaim: "コードを入力", peerConfirm: "フレーズを確認して連携", peerTargets: "送信先", peerSend: "選んだ端末へ送信", peerReceived: "端末からの受信", peerEmpty: "まだ端末はありません。追加するか、別の端末のコードを入力してください。", peerPending: "処理しています…", peerWaiting: "両方の端末で名前とフレーズを確認してください。コードは5分で失効します。", peerPaired: "連携しました。送信先を選べます。", peerFailed: "完了できませんでした。接続とコードの期限を確認して、もう一度試してください。", peerSent: "選んだ端末の受信箱へ送りました。", peerPartial: "一部の端末に送れませんでした。選択を変えずに再送できます。", peerNeedTarget: "結果と送信先を選んでください。", peerRemove: "解除", peerRemoveConfirm: "この端末との連携を解除しますか？", peerOffline: "接続できません。受信は接続後に再開します。", peerOneResult: "先頭の読み取り結果を送信します。", peerNotifications: "通知を有効にしました。", peerNotificationInUse: "通知を追加できませんでした。現在の通知設定は変わりません。", peerNotificationFailed: "通知を準備できませんでした。ブラウザの許可と対応状況を確認してください。",
    devicesEyebrow: "連携先", devicesTitle: "デバイス", devicesBody: "このPCに接続している端末と高速通知を管理します。", thisPcLabel: "このPC", thisBrowser: "このブラウザ", connectedDevices: "接続中のデバイス", noDevices: "連携すると、ここにスマホの名前が表示されます。", mobileConnected: "連携中のスマホ: {{mobile}}。通知と受信箱はこのページでまとめて管理します。", mobileConnector: "連携中のスマホ: {{mobile}}。Chrome拡張もこのPCの高速通知用に接続されています。", fastNotificationKicker: "Chrome拡張", fastNotificationTitle: "高速通知", connectorNone: "Chrome拡張を入れると、このPCへの高速通知に使えます。受信箱は増えません。", connectorFound: "Chrome拡張を検出しました。接続すると、追加の連携コードなしで高速通知を使えます。", connectorConnected: "Chrome拡張が高速通知コネクタとして接続済みです。通知を押すと、URLは直接開き、文字列はこの受信箱を開きます。", connectorConnecting: "Chrome拡張を接続しています…", connectorConnect: "Chrome拡張を接続", connectorDisconnect: "Chrome拡張を解除",
    settingsEyebrow: "このブラウザ", settingsTitle: "設定", settingsBody: "表示と言語の設定はこの端末だけに保存されます。", appearanceTitle: "外観", appearanceBody: "画面の明るさを選べます。", themeSystem: "システム", themeLight: "ライト", themeDark: "ダーク", languageTitle: "言語", languageBody: "表示する言語を選べます。", notificationTitle: "通知", notificationBody: "Webを閉じていても、スマホからの受信を通知できます。", privacyTitle: "連携とプライバシー", privacyBody: "リンクは自動で開きません。受信内容は未読のまま10分で消えます。", disconnectPc: "このPCとの連携を解除", revokeNone: "解除する連携はありません。", revokeDone: "このPCとの連携を解除しました。", revokePending: "このPCの受信を停止しました。連携解除を確認しています。", revokeUnconfirmed: "このPCの受信を停止しました。連携解除の完了を確認できませんでした。", revokeConfirm: "このPCとスマホの連携を解除しますか？",
    genericError: "通信に失敗しました。", rateLimited: "試行回数が多すぎます。少し待ってから試してください。", expired: "連携コードの有効期限が切れました。", unauthorized: "連携情報を確認できませんでした。", alreadyClaimed: "このコードは別のスマホで入力済みです。", invalidSubscription: "このブラウザでは通知を登録できませんでした。", linkExpired: "Chrome拡張の接続時間が切れました。もう一度試してください。", connectorFailure: "Chrome拡張を接続できませんでした。拡張を再読み込みしてから、もう一度接続してください。"
  },
  en: {
    scanCopyPending: "Copying…",
    navScan: "Scan", scanTitle: "Scan a QR code", scanPrivacy: "Images and video are decoded on this device. Results are not sent automatically.", scanPreview: "Camera preview", scanStart: "Scan with camera", scanStop: "Stop", scanImage: "Choose image", scanPending: "Waiting for camera permission…", scanReading: "Scanning…", scanImagePending: "Reading image…", scanFound: "Decoded. Restart the camera or choose an image for the next code.", scanEmpty: "No QR code found. Choose an image showing the whole code.", scanDenied: "Camera permission was denied. Allow it in browser settings or choose an image.", scanUnavailable: "Camera unavailable. Choose an image to scan instead.", scanFailure: "Could not decode. Try another image or the camera.", scanStopped: "Scanning stopped.", scanCopyFailed: "Could not copy. Select the result text and copy it.", scanImageSize: "Choose an image no larger than 20 MB.",
    pairInvitationTitle: "Invitation for a new PC", pairInvitationBody: "Enter the invitation code you received from your administrator.", pairInvitationLabel: "Invitation code", pairInvitationContinue: "Continue", pairInvitationInvalid: "Could not verify the invitation. Contact your administrator if you need a new one.",
    navInbox: "Inbox", navDevices: "Devices", navSettings: "Settings", navMenu: "Main menu", railNote: "Open content scanned on your phone safely on this PC.", progressLabel: "Setup progress", notificationForeground: "A new scan result arrived from your phone.",
    setupEyebrow: "Prepare this PC", setupTitle: "Set up this PC", setupBody: "Receive links and text scanned on your phone here.", setupCardKicker: "First step", setupCardTitle: "Link your phone", setupCardBody: "Enter the code shown here in the phone app, then confirm it on both screens.", setupStart: "Link your phone", pairPreparing: "Preparing link code…", pairVerificationTitle: "Confirm pairing", pairVerificationBody: "Complete the check to create a pairing code.", pairVerificationCancel: "Cancel", pairVerificationFailed: "The check could not be completed. Please try again.", pairSaveFailed: "Could not save the new link code. Please try again.", stepPrepare: "Prepare PC", stepCode: "Enter code", stepConfirm: "Confirm both", stepReady: "Start receiving",
    pairCodeEyebrow: "Enter this code on your phone", pairCodeKicker: "Use the phone app", pairCodeTitle: "Open the app and enter the code", pairCodeBody: "A confirmation phrase appears here after the code is entered.", pairPhraseLabel: "Confirmation phrase", pairConfirm: "Confirm on this PC", pairRestart: "Create another code", pairWaiting: "Enter the code in the phone app.", pairClaimed: " entered the code. Compare the confirmation phrase before confirming.", pairComplete: "Linking is complete.", pairExpired: "The link code expired. Create a new one.", pairRevoked: "This link was removed. Link again.", pairExpiry: "{{time}} remaining",
    inboxEyebrow: "PC link", inboxTitle: "Inbox", inboxBody: "Review and open content delivered from your phone.", notificationEnable: "Enable web notifications", notificationEnabled: "Web notifications enabled", notificationReady: "This browser can now receive notifications.", notificationPreparing: "Preparing notifications…", notificationNeedPair: "Link a phone first.", notificationUnsupported: "This browser does not support web notifications.", notificationDenied: "Notifications were not allowed. You can allow them in your browser settings.", notificationUnknown: "Could not check notification status. Reload this page.", pushUnavailable: "Web notifications are not ready yet. Ask the administrator to finish notification setup, then try again.", recentTitle: "Recent deliveries", connectionChecking: "Checking connection", connectionNone: "Not connected", connectionActive: "{{count}} connected", emptyKicker: "Ready", emptyTitle: "Nothing received yet", emptyBody: "QR codes, barcodes, and URL text scanned on the phone arrive here.", eventUrl: "Link", eventText: "Text", copy: "Copy", copied: "Copied", open: "Open",
    peerForegroundNotification: "A scan result arrived from a linked device.",
    peerResultLabel: "Result to send", peerInboxEmpty: "Nothing received yet.",
    peerRefreshed: "Device list refreshed.", peerRemoved: "Device disconnected.", peerNotificationUnsupported: "Background notifications are unavailable in this browser. Keep the inbox open to receive.", peerNotificationDenied: "Notifications are not allowed. Allow them in browser site settings, then retry.", peerNotificationUnavailable: "Background notifications are not configured yet. Keep the inbox open to receive.", peerTitle: "Linked devices", peerAdd: "Add a device", peerRefresh: "Refresh", peerCodeLabel: "Code from another device", peerClaim: "Enter code", peerConfirm: "Confirm phrase and link", peerTargets: "Send to", peerSend: "Send to selected devices", peerReceived: "Received from devices", peerEmpty: "No devices yet. Add one or enter a code from another device.", peerPending: "Working…", peerWaiting: "Compare device names and the phrase on both screens. The code expires after five minutes.", peerPaired: "Linked. You can select destinations.", peerFailed: "Could not finish. Check your connection and code expiry, then try again.", peerSent: "Sent to the selected inboxes.", peerPartial: "Some deliveries failed. Retry without changing the selection.", peerNeedTarget: "Choose a result and at least one destination.", peerRemove: "Disconnect", peerRemoveConfirm: "Disconnect this device?", peerOffline: "Offline. Receiving resumes after reconnecting.", peerOneResult: "The first scan result will be sent.", peerNotifications: "Notifications enabled.", peerNotificationInUse: "Could not add notifications. Your existing settings are unchanged.", peerNotificationFailed: "Could not prepare notifications. Check browser permission and support.",
    devicesEyebrow: "Connections", devicesTitle: "Devices", devicesBody: "Manage devices linked to this PC and fast notifications.", thisPcLabel: "This PC", thisBrowser: "This browser", connectedDevices: "Connected devices", noDevices: "A linked phone will appear here.", mobileConnected: "Linked phone: {{mobile}}. Manage notifications and the inbox on this page.", mobileConnector: "Linked phone: {{mobile}}. Chrome extension fast notifications are also connected.", fastNotificationKicker: "Chrome extension", fastNotificationTitle: "Fast notifications", connectorNone: "Install the Chrome extension to use fast notifications on this PC. It does not create another inbox.", connectorFound: "Chrome extension found. Connect it to use fast notifications without another link code.", connectorConnected: "The Chrome extension is connected for fast notifications. URLs open directly; text opens this inbox.", connectorConnecting: "Connecting the Chrome extension…", connectorConnect: "Connect Chrome extension", connectorDisconnect: "Disconnect Chrome extension",
    settingsEyebrow: "This browser", settingsTitle: "Settings", settingsBody: "Appearance and language are saved only in this browser.", appearanceTitle: "Appearance", appearanceBody: "Choose how the interface looks.", themeSystem: "System", themeLight: "Light", themeDark: "Dark", languageTitle: "Language", languageBody: "Choose the interface language.", notificationTitle: "Notifications", notificationBody: "Get notified even when this web page is closed.", privacyTitle: "Link and privacy", privacyBody: "Links never open automatically. Unread content expires after ten minutes.", disconnectPc: "Disconnect this PC", revokeNone: "There is no link to remove.", revokeDone: "This PC was disconnected.", revokePending: "This PC has stopped receiving. Checking whether disconnection is complete.", revokeUnconfirmed: "This PC has stopped receiving. We could not confirm that disconnection completed.", revokeConfirm: "Disconnect this PC and phone?",
    genericError: "Could not connect.", rateLimited: "Too many attempts. Wait a moment and try again.", expired: "The link code expired.", unauthorized: "Could not verify link information.", alreadyClaimed: "Another phone has already entered this code.", invalidSubscription: "Could not register notifications in this browser.", linkExpired: "The Chrome extension connection expired. Connect it again.", connectorFailure: "Could not connect the Chrome extension. Reload the extension and try again."
  }
};

const state: ReceiverState = {
  pairing: false, pairingError: "", pairEpoch: 0, localRevocation: null, revocationFeedback: null, credential: loadCredential() as ReceiverState["credential"], socket: null, poll: null, socketRetryTimer: null, socketRetryDelay: 2000, events: new Map(),
  connectorRequest: 0, connectorStatusSequence: 0, appliedConnectorStatusSequence: 0, extensionId: null, connector: null, connectorError: "", pendingAcks: new Map(),
  preferences: loadPreferences(), activeView: "inbox", notification: { enabled: false, statusKey: "", status: "", isError: false, supported: true }
};
const $ = <S extends string>(selector: S) => document.querySelector(selector)! as S extends "#event-template" ? HTMLTemplateElement : S extends "#confirm-web" | "#notification-button" | "#settings-notification-button" ? HTMLButtonElement : HTMLElement;
const interpolate = (value: string, fields: Fields = {}) => value.replace(/{{(\w+)}}/g, (_, field) => String(fields[field] ?? ""));
const t = (name: string, fields?: Fields) => interpolate(messages[state.preferences.locale][name as keyof typeof messages.ja] ?? name, fields);

document.querySelectorAll<HTMLElement>(".nav-item").forEach((button) => button.addEventListener("click", () => showView(button.dataset['view'])));
$("#start-pairing").addEventListener("click", startPairing);
$("#restart-pairing").addEventListener("click", startPairing);
$("#confirm-web").addEventListener("click", () => confirmPair("web"));
$("#notification-button").addEventListener("click", requestNotifications);
$("#settings-notification-button").addEventListener("click", requestNotifications);
$("#disconnect-web").addEventListener("click", revokePair);
$("#connect-extension").addEventListener("click", connectExtension);
$("#disconnect-extension").addEventListener("click", disconnectExtension);
document.querySelectorAll<HTMLElement>("[data-theme-choice]").forEach((button) => button.addEventListener("click", () => {
  const theme = button.dataset['themeChoice'];
  if (theme === "system" || theme === "light" || theme === "dark") updatePreferences({ theme });
}));
document.querySelectorAll<HTMLElement>("[data-locale-choice]").forEach((button) => button.addEventListener("click", () => {
  const locale = button.dataset['localeChoice'];
  if (locale === "ja" || locale === "en") updatePreferences({ locale });
}));
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (state.preferences.theme === "system") applyPreferences(); });
window.addEventListener("message", receiveExtensionBridge);
window.postMessage({ source: "qr-scan-web", type: "page-ready" }, location.origin);

const scanner = createScanner({ t });
const peers = createPeerClient({ t, results: () => scanner.results(), browserLabel, activePair, revokePair });
scanner.subscribeResults(() => peers.refreshSend());
applyPreferences();
if (state.credential) resumePairing(); else renderUnpaired();

function showView(name: unknown) {
  if (name !== "scan") scanner.stop();
  state.activeView = name;
  document.querySelectorAll<HTMLElement>(".view").forEach((view) => { view.hidden = view.id !== `${name}-view`; });
  document.querySelectorAll<HTMLElement>(".nav-item").forEach((button) => {
    const active = button.dataset['view'] === name;
    button.classList.toggle("active", active);
    button.setAttribute("aria-current", active ? "page" : "false");
  });
}

function setAppearanceMeta(name: "theme-color" | "color-scheme", content: string) {
  const meta = document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`) ?? document.createElement("meta");
  meta.name = name;
  meta.content = content;
  if (!meta.isConnected) document.head.append(meta);
}

function applyAppearance(preference: Theme) {
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = preference === "system" ? (systemDark ? "dark" : "light") : preference;
  document.documentElement.dataset['theme'] = theme;
  setAppearanceMeta("color-scheme", theme);
  const canvas = getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim();
  if (canvas) setAppearanceMeta("theme-color", canvas);
}

function applyPreferences() {
  document.documentElement.lang = state.preferences.locale;
  applyAppearance(state.preferences.theme);
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((element) => { element.textContent = t(element.dataset['i18n'] ?? ""); });
  document.querySelectorAll<HTMLElement>("[data-i18n-aria]").forEach((element) => { element.setAttribute("aria-label", t(element.dataset['i18nAria'] ?? "")); });
  document.querySelectorAll<HTMLElement>("[data-theme-choice]").forEach((button) => {
    const selected = button.dataset['themeChoice'] === state.preferences.theme;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  document.querySelectorAll<HTMLElement>("[data-locale-choice]").forEach((button) => {
    const selected = button.dataset['localeChoice'] === state.preferences.locale;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  $("#this-pc-name").textContent = t("thisBrowser");
  if (state.credential?.status === "paired") { renderInbox(); renderConnector(); }
  else if (state.credential) renderPairing();
  else if (state.revocationFeedback) renderRevocationFeedback(state.revocationFeedback);
  else setUnpairedFeedback(t("setupBody"));
  renderPairingPending();
  renderNotificationControls();
  state.events.forEach((event) => refreshEventCopy(event));
  scanner.refresh();
  peers.refreshCopy();
}

function updatePreferences(next: Partial<Preferences>) {
  state.preferences = { ...state.preferences, ...next };
  localStorage.setItem(preferencesKey, JSON.stringify(state.preferences));
  applyPreferences();
}

function renderPairingPending() {
  for (const [selector, label] of [["#start-pairing", "setupStart"], ["#restart-pairing", "pairRestart"]] as const) {
    const button = document.querySelector<HTMLButtonElement>(selector)!;
    button.disabled = state.pairing;
    button.setAttribute("aria-busy", String(state.pairing));
    button.textContent = t(state.pairing ? "pairPreparing" : label);
  }
}

type PairingWidget = {
  render(target: HTMLElement, options: {
    sitekey: string; action: string; theme: string; language: Locale; size: "compact";
    callback(token: string): void; "error-callback"(): void; "expired-callback"(): void; "timeout-callback"(): void;
  }): string;
  remove(widgetId: string): void;
};

let widgetLoad: Promise<PairingWidget> | undefined;

function loadPairingWidget(): Promise<PairingWidget> {
  const provider = () => (window as Window & { turnstile?: PairingWidget }).turnstile;
  const available = provider();
  if (available) return Promise.resolve(available);
  if (widgetLoad) return widgetLoad;
  widgetLoad = new Promise<PairingWidget>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    const fail = () => {
      window.clearTimeout(timeout);
      script.remove();
      reject(new Error(t("pairVerificationFailed")));
    };
    const timeout = window.setTimeout(fail, 10_000);
    script.addEventListener("error", fail, { once: true });
    script.addEventListener("load", () => {
      const widget = provider();
      if (!widget) return fail();
      window.clearTimeout(timeout);
      resolve(widget);
    }, { once: true });
    document.head.append(script);
  }).catch(error => {
    widgetLoad = undefined;
    throw error;
  });
  return widgetLoad;
}

function verifyPairingInBrowser(siteKey: string): Promise<string> {
  const dialog = document.querySelector<HTMLDialogElement>("#pairing-proof-dialog")!;
  const container = $("#pairing-proof-widget");
  const cancel = $("#pairing-proof-cancel");
  return new Promise((resolve, reject) => {
    let render: { widget: PairingWidget; id: string } | undefined;
    let finished = false;
    const settle = (token?: string, error?: unknown) => {
      if (finished) return;
      finished = true;
      cancel.removeEventListener("click", cancelAttempt);
      dialog.removeEventListener("cancel", onCancel);
      try {
        if (render) render.widget.remove(render.id);
      } catch {
        // Provider cleanup must not block closing the dialog or a retry.
      }
      container.replaceChildren();
      dialog.close();
      if (token) resolve(token);
      else reject(error ?? new Error(t("pairVerificationFailed")));
    };
    const cancelAttempt = () => settle(undefined, new DOMException("", "AbortError"));
    const onCancel = (event: Event) => { event.preventDefault(); cancelAttempt(); };
    cancel.addEventListener("click", cancelAttempt);
    dialog.addEventListener("cancel", onCancel);
    dialog.showModal();
    void loadPairingWidget().then(widget => {
      if (finished) return;
      const id = widget.render(container, {
        sitekey: siteKey, action: "qr_pairing", language: state.preferences.locale, size: "compact",
        theme: document.documentElement.dataset['theme'] === "dark" ? "dark" : "light",
        callback: token => settle(token),
        "error-callback": () => settle(), "expired-callback": () => settle(), "timeout-callback": () => settle(),
      });
      if (finished) widget.remove(id);
      else render = { widget, id };
    }).catch(error => settle(undefined, error));
  });
}

function promptPairingInvitation(): Promise<string> {
  const dialog = $("#pairing-invitation-dialog") as HTMLDialogElement;
  const input = $("#pairing-invitation") as HTMLInputElement;
  dialog.returnValue = "";
  return new Promise((resolve, reject) => {
    dialog.addEventListener("close", () => {
      const invitation = input.value;
      input.value = "";
      if (dialog.returnValue === "accept") resolve(invitation);
      else reject(new DOMException("", "AbortError"));
    }, { once: true });
    dialog.showModal();
  });
}

async function requestPairingCode(invitation?: string): Promise<Fields> {
  const body = { label: browserLabel(), invitation };
  try {
    return await api("/api/v1/pairs", { method: "POST", body }) as Fields;
  } catch (error) {
    const reply = error as Partial<ApiError> | null;
    if (!invitation && reply?.status === 403 && reply.code === "pair_invitation_required") {
      return requestPairingCode(await promptPairingInvitation());
    }
    if (reply?.status !== 428 || reply.code !== "pairing_proof_required" || !reply.siteKey) throw error;
    const proof = await verifyPairingInBrowser(reply.siteKey);
    return await api("/api/v1/pairs", { method: "POST", body: { ...body, proof } }) as Fields;
  }
}

async function startPairing() {
  if (state.pairing) return;
  const action = state.credential ? $("#restart-pairing") : $("#start-pairing");
  const hadActionFocus = document.activeElement === action;
  let created = false;
  if (state.revocationFeedback) {
    state.revocationFeedback = null;
    setUnpairedFeedback(t("setupBody"));
  }
  state.pairing = true;
  state.pairingError = "";
  renderPairingPending();
  try {
    const pair = await requestPairingCode();
    if (!isCanonicalPairCode(pair['code']) || typeof pair['receiverId'] !== "string") throw new Error(t("unauthorized"));
    const credential: CredentialFields = { ...pair, role: "web" };
    try { sessionStorage.setItem(key, JSON.stringify(credential)); }
    catch { throw new Error(t("pairSaveFailed")); }
    closeConnection();
    resetPairContext();
    state.credential = credential;
    renderPairing();
    created = true;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) {
      const retryMessage = messageFor(error);
      if (!state.credential) setUnpairedFeedback(retryMessage, true);
      else {
        state.pairingError = retryMessage;
        setPairStatus(retryMessage, true);
      }
    }
  } finally {
    state.pairing = false;
    renderPairingPending();
    if (!created && hadActionFocus && document.activeElement === document.body && !action.closest("[hidden]")) action.focus();
  }
  await refreshPairing();
}

async function resumePairing() { renderPairing(); await refreshPairing(); }

async function refreshPairing() {
  const pending = state.credential;
  if (!pending || state.pairing) return;
  if (typeof pending.receiverId !== "string") return renderUnpaired(t("unauthorized"), true, true);
  if (state.poll !== null) window.clearTimeout(state.poll);
  state.poll = null;
  try {
    const detail = await api(pairPath(pending.code, "status"), { headers: pairingHeaders(pending.receiverId) }) as Fields;
    if (state.credential !== pending || state.pairing) return;
    if (detail['code'] !== pending.code || (detail['attemptId'] ?? detail['receiverId']) !== pending.receiverId) {
      if (pending.status !== "paired") return renderUnpaired(t("pairExpired"), true, true);
      return setPairStatus(t("unauthorized"), true);
    }
    if (detail['status'] === "revoked") {
      observeRevocation(t("pairRevoked"), pending.status !== "paired");
      return;
    }
    const credential = {
      ...pending, status: detail['status'], phrase: detail['phrase'], expiresAt: detail['expiresAt'],
      peerLabel: detail['peerLabel'], selfConfirmed: detail['selfConfirmed'],
    };
    state.credential = credential;
    if (detail['status'] === "paired") {
      localStorage.setItem(key, JSON.stringify(state.credential));
      sessionStorage.removeItem(key);
      renderInbox();
      await Promise.all([loadEvents(), syncConnector(), refreshWebPushStatus()]);
      if (state.credential === credential && !state.pairing) openSocket();
      return;
    }
    if (detail['status'] === "expired") return renderUnpaired(t("pairExpired"), true, pending.status !== "paired");
    renderPairing();
    schedulePairRefresh();
  } catch (error) { handlePairAttemptError(pending, error); }
}

async function confirmPair(role: string) {
  const pending = state.credential;
  if (!pending || state.pairing || typeof pending.receiverId !== "string") return;
  try {
    const response = await api(pairPath(pending.code, "confirm"), {
      method: "POST", body: { role, token: pending.token, attemptId: pending.receiverId },
    }) as { status?: unknown; attemptId?: unknown };
    if (state.credential !== pending || state.pairing) return;
    if (response.attemptId !== undefined && response.attemptId !== pending.receiverId) {
      return renderUnpaired(t("pairExpired"), true, true);
    }
    setPairStatus(response.status === "paired" ? t("pairComplete") : t("pairWaiting"));
    $("#confirm-web").disabled = true;
    await refreshPairing();
  } catch (error) { handlePairAttemptError(pending, error); }
}

function handlePairAttemptError(pending: CredentialFields, error: unknown) {
  if (state.credential !== pending || state.pairing) return;
  const reply = error as Partial<ApiError> | null;
  const expired = (reply?.status === 410 && reply.code === "expired")
    || (reply?.status === 409 && reply.code === "pair_attempt_changed")
    || (reply?.status === 404 && reply.code === "not_found"
      && typeof pending.expiresAt === "number" && pending.expiresAt <= Date.now());
  if (pending.status !== "paired" && expired) return renderUnpaired(t("pairExpired"), true, true);
  setPairStatus(messageFor(error), true);
  if (pending.status === "paired") return;
  if (reply?.status === 401) $("#restart-pairing").hidden = false;
  else schedulePairRefresh();
}

function schedulePairRefresh() {
  if (state.poll === null) state.poll = window.setTimeout(refreshPairing, 1800);
}

function activePair(): PairIdentity | null {
  const credential = state.credential;
  if (credential?.status !== "paired" || !isCanonicalPairCode(credential.code)
    || typeof credential.receiverId !== "string" || !credential.receiverId) return null;
  return { code: credential.code, receiverId: credential.receiverId, epoch: state.pairEpoch };
}

function isActivePair(pair: PairIdentity): boolean {
  return state.pairEpoch === pair.epoch && state.credential?.status === "paired"
    && state.credential.code === pair.code && state.credential.receiverId === pair.receiverId;
}

async function loadEvents(pair = activePair()) {
  if (!pair || !isActivePair(pair)) return;
  const data = await api(`${pairPath(pair.code, "events")}?receiver=${encodeURIComponent(pair.receiverId)}`, { headers: authHeaders() }) as { events: unknown };
  if (!isActivePair(pair)) return;
  await Promise.all((data.events as EventFields[]).map(async (event) => {
    addEvent(event);
    await acknowledgeEvent(pair, event.id, event.expiresAt);
  }));
}

function openSocket(pair = activePair()) {
  if (!pair || !isActivePair(pair) || state.socket || state.socketRetryTimer !== null) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${location.host}${pairPath(pair.code, "ws")}`);
  state.socket = socket;
  const ownsSocket = () => state.socket === socket && isActivePair(pair);
  socket.addEventListener("message", (message: MessageEvent<unknown>) => {
    if (!ownsSocket()) return;
    const data = JSON.parse(message.data as string) as { type?: unknown; event?: unknown; mobileLabel?: unknown; by?: unknown };
    if (data.type === "handoff") void receiveHandoff(pair, data.event);
    if (data.type === "claimed") {
      state.credential = { ...state.credential, peerLabel: data.mobileLabel };
      renderPairing();
      setPairStatus(`${data.mobileLabel}${t("pairClaimed")}`);
      $("#confirm-web").disabled = false;
    }
    if (data.type === "paired") void refreshPairing();
    if (data.type === "revoked") observeRevocation(`${data.by} ${t("pairRevoked")}`);
  });
  socket.addEventListener("open", () => {
    if (!ownsSocket()) return;
    state.socketRetryDelay = 2000;
    void loadEvents(pair).catch(() => {});
  });
  socket.addEventListener("close", () => {
    if (!ownsSocket()) return;
    state.socket = null;
    const delay = state.socketRetryDelay;
    state.socketRetryDelay = Math.min(30_000, delay * 2);
    state.socketRetryTimer = window.setTimeout(() => {
      state.socketRetryTimer = null;
      if (!isActivePair(pair)) return;
      void loadEvents(pair).catch(() => {});
      openSocket(pair);
    }, delay + Math.floor(Math.random() * delay / 4));
  });
}

function closeConnection() {
  if (state.poll !== null) window.clearTimeout(state.poll);
  state.poll = null;
  if (state.socketRetryTimer !== null) window.clearTimeout(state.socketRetryTimer);
  state.socketRetryTimer = null;
  state.socketRetryDelay = 2000;
  const socket = state.socket;
  state.socket = null;
  socket?.close();
}

function resetPairContext() {
  state.pairEpoch += 1;
  state.localRevocation = null;
  state.revocationFeedback = null;
  for (const pending of state.pendingAcks.values()) window.clearTimeout(pending.timer);
  state.pendingAcks.clear();
  state.events.clear();
  $("#event-list").replaceChildren();
  $("#empty-inbox").hidden = false;
  state.connector = null;
  state.connectorError = "";
  state.notification = { enabled: false, statusKey: "", status: "", isError: false, supported: true };
  $("#notification-button").disabled = false;
  $("#settings-notification-button").disabled = false;
}

function renderUnpaired(message = "", isError = false, retainSavedLink = false) {
  closeConnection();
  state.pairingError = "";
  const focusSetup = $("#pairing-panel").contains(document.activeElement);
  const previous = state.credential;
  state.credential = null;
  resetPairContext();
  if (previous) {
    removeSavedAttempt(sessionStorage, previous);
    if (!retainSavedLink) removeSavedAttempt(localStorage, previous);
  }
  $("#unpaired-panel").hidden = false;
  $("#pairing-panel").hidden = true;
  $("#inbox-panel").hidden = true;
  $("#connector-panel").hidden = true;
  setUnpairedFeedback(message || t("setupBody"), isError);
  renderDeviceSummary();
  renderNotificationControls();
  if (focusSetup) $("#start-pairing").focus();
}

function removeSavedAttempt(storage: Storage, attempt: CredentialFields) {
  const saved = readSavedCredential(storage);
  if (saved?.code === attempt.code && saved?.receiverId === attempt.receiverId) storage.removeItem(key);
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
  const codeStep = $("#pair-progress-step");
  const confirmStep = $("#pair-confirm-progress-step");
  codeStep.classList.toggle("is-current", !claimed);
  codeStep.classList.toggle("is-complete", claimed);
  confirmStep.classList.toggle("is-current", claimed);
  $("#pair-confirm-progress-line").classList.toggle("is-complete", claimed);
  codeStep.setAttribute("aria-current", claimed ? "false" : "step");
  confirmStep.setAttribute("aria-current", claimed ? "step" : "false");
  $("#pairing-eyebrow").textContent = claimed ? t("pairPhraseLabel") : t("pairCodeEyebrow");
  $("#pairing-card-kicker").textContent = claimed ? t("pairPhraseLabel") : t("pairCodeKicker");
  $("#pairing-title").textContent = claimed ? t("pairPhraseLabel") : t("pairCodeTitle");
  $("#pairing-instruction").textContent = claimed ? `${state.credential.peerLabel}${t("pairClaimed")}` : t("pairCodeBody");
  $("#confirm-web").hidden = !claimed;
  $("#confirm-web").disabled = !claimed || Boolean(state.credential.selfConfirmed);
  $("#restart-pairing").hidden = claimed;
  if (claimed) state.pairingError = "";
  setPairStatus(state.pairingError || (claimed ? `${state.credential.peerLabel}${t("pairClaimed")}` : t("pairWaiting")), Boolean(state.pairingError));
}

function renderInbox() {
  state.pairingError = "";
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
  if (typeof event.id !== "string" || state.events.has(event.id)) return false;
  state.events.set(event.id, event);
  const fragment = $("#event-template").content.cloneNode(true) as DocumentFragment;
  const item = fragment.querySelector<HTMLElement>(".event")!;
  item.dataset['eventId'] = event.id;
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

async function receiveHandoff(pair: PairIdentity, incoming: unknown) {
  const event = incoming as EventFields | null | undefined;
  if (!event?.id || !isActivePair(pair)) return;
  if (addEvent(event)) showForegroundNotification(event);
  await acknowledgeEvent(pair, event.id, event.expiresAt);
}

async function acknowledgeEvent(pair: PairIdentity, eventId: unknown, expiresAt: unknown) {
  if (!isActivePair(pair) || typeof eventId !== "string" || !eventId) return;
  try {
    await api(pairPath(pair.code, "ack"), { method: "POST", body: { eventId } });
    if (!isActivePair(pair)) return;
    const pending = state.pendingAcks.get(eventId); if (pending) window.clearTimeout(pending.timer); state.pendingAcks.delete(eventId);
  } catch { scheduleAckRetry(pair, eventId, expiresAt); }
}

function scheduleAckRetry(pair: PairIdentity, eventId: string, expiresAt: unknown) {
  if (!isActivePair(pair) || state.pendingAcks.has(eventId)) return;
  const expiresAtMs = typeof expiresAt === "number" && expiresAt > Date.now() ? expiresAt : Date.now() + 10 * 60 * 1000;
  const retry = () => {
    const pending = state.pendingAcks.get(eventId); if (!pending || !isActivePair(pair)) return;
    if (Date.now() >= pending.expiresAt) { state.pendingAcks.delete(eventId); return; }
    pending.attempt += 1; void acknowledgeEvent(pair, eventId, pending.expiresAt);
    if (state.pendingAcks.has(eventId)) pending.timer = window.setTimeout(retry, Math.min(30_000, 1_000 * 2 ** pending.attempt));
  };
  state.pendingAcks.set(eventId, { attempt: 0, expiresAt: expiresAtMs, timer: window.setTimeout(retry, 1_000) });
}

async function requestNotifications() {
  const pair = activePair();
  if (!pair) return setNotificationStatusKey("notificationNeedPair", true);
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return setNotificationStatusKey("notificationUnsupported", true);
  const buttons = [$("#notification-button"), $("#settings-notification-button")];
  buttons.forEach((button) => { button.disabled = true; });
  setNotificationStatusKey("notificationPreparing");
  try {
    const permission = await Notification.requestPermission();
    if (!isActivePair(pair)) return;
    const permissionState = notificationPermissionState(permission);
    if (!permissionState.continueSetup) return setNotificationStatusKey(permissionState.statusKey, permissionState.isError);
    const registration = await navigator.serviceWorker.register("/service-worker.js", { scope: "/" });
    const { publicKey } = await api("/api/v1/vapid-public-key") as { publicKey?: unknown };
    let subscription = await registration.pushManager.getSubscription();
    if (!isActivePair(pair)) return;
    if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToUint8Array(publicKey) });
    if (!isActivePair(pair)) return;
    await api(pairPath(pair.code, "push-subscriptions"), { method: "POST", body: { subscription: subscription.toJSON() } });
    if (!isActivePair(pair)) return;
    state.notification.enabled = true;
    state.notification.statusKey = "notificationReady";
    state.notification.status = "";
    state.notification.isError = false;
    renderNotificationControls();
  } catch (error) {
    if (isActivePair(pair)) setNotificationStatus(messageFor(error), true);
  } finally {
    if (isActivePair(pair)) buttons.forEach((button) => { button.disabled = false; });
  }
}

async function refreshWebPushStatus(pair = activePair()) {
  if (!pair || !isActivePair(pair)) return;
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
    if (!isActivePair(pair)) return;
    registration?.active?.postMessage({ type: "retry-handoff-acks" });
    const subscription = await registration?.pushManager.getSubscription();
    if (!isActivePair(pair)) return;
    state.notification.supported = true;
    state.notification.enabled = Boolean(subscription && Notification.permission === "granted");
    state.notification.statusKey = state.notification.enabled ? "notificationReady" : "";
    state.notification.status = "";
    state.notification.isError = false;
    renderNotificationControls();
  } catch { if (isActivePair(pair)) setNotificationStatusKey("notificationUnknown", true); }
}

function receiveExtensionBridge(event: MessageEvent<unknown>) {
  if (event.source !== window || event.origin !== location.origin || !event.data || (event.data as { source?: unknown }).source !== "qr-scan-extension") return;
  if ((event.data as { type?: unknown }).type === "ready") {
    if (!/^[a-p]{32}$/.test(((event.data as { extensionId?: unknown }).extensionId ?? "") as string)) return;
    state.extensionId = (event.data as { extensionId?: unknown }).extensionId; state.connectorError = ""; renderConnector(); return;
  }
  if ((event.data as { type?: unknown }).type === "connector-result") {
    // Legacy results do not identify the pair. Use them only as a refresh hint.
    const pair = activePair();
    const request = state.connectorRequest;
    if (pair) window.setTimeout(() => { void syncConnector(pair, request).catch(() => {}); }, 250);
  }
}

async function syncConnector(pair = activePair(), request = state.connectorRequest) {
  if (!pair || !isActivePair(pair) || state.connectorRequest !== request) return;
  const sequence = ++state.connectorStatusSequence;
  const data = await api(pairPath(pair.code, "connector-status")) as { connector?: ConnectorFields | null } | null;
  if (!isActivePair(pair) || state.connectorRequest !== request) return;
  const connector = data?.connector;
  if (connector !== null && (typeof connector?.extensionId !== "string" || !/^[a-p]{32}$/.test(connector.extensionId))) return;
  // A newer read only supersedes this result once it has returned a valid status.
  if (sequence <= state.appliedConnectorStatusSequence) return;
  state.appliedConnectorStatusSequence = sequence;
  state.connector = connector;
  if (state.connector) state.connectorError = "";
  renderConnector();
}
async function connectExtension() {
  const pair = activePair();
  if (!pair || typeof state.extensionId !== "string") return;
  const extensionId = state.extensionId;
  const request = ++state.connectorRequest;
  const ownsRequest = () => isActivePair(pair) && state.connectorRequest === request;
  try {
    state.connectorError = "";
    const link = await api(pairPath(pair.code, "connector-link"), {
      method: "POST", body: { extensionId, delivery: "chrome-runtime" }
    }) as { token?: unknown; delivery?: unknown };
    if (!ownsRequest()) return;
    if (typeof link.token !== "string") throw new Error("request_failed");
    const token = link.token;
    $("#connector-description").textContent = t("connectorConnecting");
    if ((link.delivery === "page-bridge" || link.delivery === undefined) && !token.startsWith("runtime.")) {
      window.postMessage({ source: "qr-scan-web", type: "connector-link", token, extensionId }, location.origin);
      window.setTimeout(() => {
        if (!ownsRequest() || state.connector) return;
        state.connectorError = t("connectorFailure");
        renderConnector();
        void syncConnector(pair, request).catch(() => {});
      }, 5_000);
      return;
    }
    const runtime = (globalThis as typeof globalThis & { chrome?: { runtime?: ExtensionRuntime } }).chrome?.runtime;
    if (link.delivery !== "chrome-runtime" || !runtime?.sendMessage) throw new Error("request_failed");
    await new Promise<void>((resolve, reject) => {
      runtime.sendMessage(extensionId, { type: "connector.claim", token, extensionId }, (response) => {
        const reply = response as { ok?: unknown; error?: unknown } | null | undefined;
        if (runtime.lastError || reply?.ok !== true) reject(new Error(typeof reply?.error === "string" ? reply.error : "request_failed"));
        else resolve();
      });
    });
    if (ownsRequest()) await syncConnector(pair, request);
  } catch (error) {
    if (!ownsRequest()) return;
    state.connectorError = extensionMessage(error instanceof Error ? error.message : "request_failed");
    renderConnector();
  }
}
async function disconnectExtension() {
  const pair = activePair();
  const extensionId = state.connector?.extensionId;
  if (!pair || !extensionId) return;
  const request = ++state.connectorRequest;
  const ownsRequest = () => isActivePair(pair) && state.connectorRequest === request;
  try {
    await api(pairPath(pair.code, "connector-disconnect"), { method: "POST", body: { extensionId } });
    if (!ownsRequest()) return;
    state.connectorRequest++;
    state.connector = null;
    renderConnector();
  } catch (error) {
    if (ownsRequest()) setPairStatus(messageFor(error), true);
  }
}
async function revokePair() {
  const pair = activePair();
  if (!pair && state.revocationFeedback) {
    showView("inbox");
    $("#start-pairing").focus();
    return;
  }
  if (!pair) return renderUnpaired(t("revokeNone"), true);
  if (state.localRevocation?.awaitingResponse) return;
  if (!window.confirm(t("revokeConfirm"))) return;
  const request: LocalRevocation = { pair, awaitingResponse: true, unpairedEpoch: null };
  state.localRevocation = request;
  const ownsFeedback = () => request.unpairedEpoch === state.pairEpoch && state.revocationFeedback === "revokePending";
  try {
    const result = await api(pairPath(pair.code, "revoke"), { method: "POST", body: { attemptId: pair.receiverId } }) as { status?: unknown } | null;
    if (result?.status !== "revoked") throw new Error(t("genericError"));
    if (isActivePair(pair)) showRevocation("revokeDone");
    else if (ownsFeedback()) renderRevocationFeedback("revokeDone");
  } catch (error) {
    if (isActivePair(pair)) setNotificationStatus(messageFor(error), true);
    else if (ownsFeedback()) renderRevocationFeedback("revokeUnconfirmed");
  } finally {
    request.awaitingResponse = false;
  }
}

function observeRevocation(message: string, retainSavedLink = false) {
  const request = state.localRevocation;
  if (!request || !isActivePair(request.pair)) return renderUnpaired(message, true, retainSavedLink);
  showRevocation(request.awaitingResponse ? "revokePending" : "revokeUnconfirmed");
  request.unpairedEpoch = state.pairEpoch;
}

function showRevocation(feedback: RevocationFeedback) {
  renderUnpaired(t(feedback), feedback === "revokeUnconfirmed");
  state.revocationFeedback = feedback;
  showView("inbox");
  $("#start-pairing").focus();
}

function renderRevocationFeedback(feedback: RevocationFeedback) {
  state.revocationFeedback = feedback;
  setUnpairedFeedback(t(feedback), feedback === "revokeUnconfirmed");
}

function setUnpairedFeedback(message: string, isError = false) {
  const feedback = $("#inbox-description");
  feedback.textContent = message;
  feedback.classList.toggle("is-error", isError);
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
function pairingHeaders(attemptId: string) { return { ...authHeaders(), "X-QR-Pair-Attempt": attemptId }; }
function readSavedCredential(storage: Storage): CredentialFields | null {
  try {
    const credential = JSON.parse(storage.getItem(key) ?? "null") as CredentialFields | null;
    return isCanonicalPairCode(credential?.code)
      && typeof credential.receiverId === "string" && credential.receiverId.length > 0 ? credential : null;
  } catch { return null; }
}
function loadCredential() { return readSavedCredential(localStorage) ?? readSavedCredential(sessionStorage); }
function defaultLocale() { const locale = navigator.language.toLowerCase(); return locale === "en" || locale.startsWith("en-") ? "en" : "ja"; }
function loadPreferences(): Preferences { try { const value = JSON.parse(localStorage.getItem(preferencesKey) ?? "{}") as { theme?: unknown; locale?: unknown }; return { theme: ["system", "light", "dark"].includes(value.theme as string) ? value.theme as Theme : "system", locale: ["ja", "en"].includes(value.locale as string) ? value.locale as Locale : defaultLocale() }; } catch { return { theme: "system", locale: defaultLocale() }; } }
function browserLabel() { return navigator.userAgent.includes("Mac") ? (state.preferences.locale === "ja" ? "Mac のブラウザ" : "Mac browser") : (state.preferences.locale === "ja" ? "このブラウザ" : "This browser"); }
function formatPairCode(code: unknown) { return typeof code === "string" && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code; }
function remainingTime(expiresAt: unknown) { const seconds = Math.max(0, Math.ceil((new Date(expiresAt as string | number).getTime() - Date.now()) / 1000)); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`; }
function base64UrlToUint8Array(value: unknown) { const padded = (value as string) + "=".repeat((4 - (value as { length: number }).length % 4) % 4); const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(binary, (character) => character.charCodeAt(0)); }
async function api(path: string, options: ApiOptions = {}): Promise<unknown> {
  const { body, ...request } = options;
  const response = await fetch(receiverApiPath(path), {
    ...request,
    headers: { "content-type": "application/json", ...request.headers },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const failure = data as { error?: unknown; siteKey?: unknown } | null;
    const code = failure?.error;
    const siteKey = typeof failure?.siteKey === "string" && failure.siteKey.length <= 128 ? failure.siteKey : undefined;
    const message = code === "pair_invitation_required" ? t("pairInvitationInvalid")
      : code === "pairing_proof_required" ? t("pairVerificationFailed") : apiMessage(code) as string;
    throw Object.assign(new Error(message), {
      status: response.status, code, siteKey,
    });
  }
  return data;
}
function apiMessage(code: unknown): unknown { return ({ rate_limited: t("rateLimited"), expired: t("expired"), unauthorized: t("unauthorized"), already_claimed: t("alreadyClaimed"), push_unavailable: t("pushUnavailable"), invalid_subscription: t("invalidSubscription"), link_expired: t("linkExpired") })[code as "rate_limited" | "expired" | "unauthorized" | "already_claimed" | "push_unavailable" | "invalid_subscription" | "link_expired"] ?? t("genericError"); }
function extensionMessage(code: unknown): unknown { return ({ link_expired: t("linkExpired"), push_unavailable: t("notificationUnsupported"), request_failed: t("connectorFailure") })[code as "link_expired" | "push_unavailable" | "request_failed"] ?? t("connectorFailure"); }
function messageFor(error: unknown) { return error instanceof Error ? error.message : t("genericError"); }
