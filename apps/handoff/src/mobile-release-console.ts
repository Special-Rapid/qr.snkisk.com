import { evaluateMobileRelease } from "./mobile-release-policy";
import { publishMobileReleasePolicy, readMobileReleasePolicy } from "./mobile-release-policy-store";

type Snapshot = Awaited<ReturnType<typeof readMobileReleasePolicy>>;
type AuditEntry = { revision: number; changed_at: number; actor: string; reason: string; mode: string };
type ConsoleChange = {
  expectedRevision: number;
  reason: string;
  settings: { mode: "normal" | "maintenance"; expiresAt: number };
};

const japanTime = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", dateStyle: "medium", timeStyle: "short",
});
const japanOffsetMs = 9 * 60 * 60_000;
const style = `
:root{font-family:system-ui,-apple-system,"Hiragino Sans",sans-serif;color:#182b4a;background:#f3f6fc;color-scheme:light}
*{box-sizing:border-box}body{margin:0;line-height:1.55}
header{background:#12264a;color:#fff;border-bottom:4px solid #3178f7}
header div,main{max-width:850px;margin:auto;padding:24px clamp(18px,5vw,40px)}
header p{margin:0;font-size:.85rem;font-weight:700}h1{font-size:clamp(1.45rem,4vw,2.1rem);margin:.3em 0 0}
main{display:grid;gap:20px;padding-block:30px 52px}h2{font-size:1.15rem;margin:0 0 14px}
section{background:#fff;border:1px solid #cfdaec;border-radius:12px;padding:clamp(16px,4vw,24px)}
.status{border-top:4px solid #3178f7}p{margin:0 0 12px}p:last-child{margin-bottom:0}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 22px;margin:0}
dt{color:#435672}dd{margin:0;font-weight:650;overflow-wrap:anywhere}
fieldset{border:0;padding:0;margin:0 0 16px;min-width:0}legend,label{font-weight:650}
label{display:block;margin:0 0 6px}.option{margin:.45rem 0;font-weight:500}
input:not([type=radio]),textarea{display:block;width:100%;max-width:33rem;padding:9px;border:1px solid #9aaeca;border-radius:6px;margin-bottom:14px}
input,textarea,button{font:inherit}textarea{resize:vertical}button{color:white;background:#145dd7;border:0;border-radius:7px;padding:10px 16px;font-weight:700;cursor:pointer}
a{color:#0f4ea9}button+a{margin-inline-start:12px}:focus-visible{outline:3px solid #d17a00;outline-offset:3px}
.audit{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}
th,td{text-align:left;padding:8px;border-bottom:1px solid #dbe4f4;vertical-align:top;overflow-wrap:anywhere}td:first-child{white-space:nowrap}
.notice{padding:12px;background:#edf4ff;border-inline-start:4px solid #3178f7}
`;

function escapeHtml(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]!);
}

function modeLabel(mode: unknown) {
  return mode === "normal" ? "通常運用" : mode === "maintenance" ? "メンテナンス"
    : mode === "update_required" ? "必須更新" : "未設定";
}

function formatTime(value: unknown) {
  return typeof value === "number" && Number.isFinite(new Date(value).valueOf()) ? japanTime.format(value) : "未設定";
}

function localTime(value: number) {
  return new Date(value + japanOffsetMs).toISOString().slice(0, 16);
}

function render(title: string, content: string, status = 200) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return new Response(`<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} | QR Scan</title>
<style nonce="${nonce}">${style}</style></head><body><header><div><p>QR Scan</p><h1>${title}</h1></div></header>
<main>${content}</main></body></html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "referrer-policy": "same-origin",
      "vary": "Accept",
      "x-content-type-options": "nosniff",
    },
  });
}

function currentState(snapshot: Snapshot, enabled: boolean, now: number) {
  const policy = snapshot?.policy as { mode?: unknown; expiresAt?: unknown } | null | undefined;
  const decision = enabled ? evaluateMobileRelease(snapshot, null, now) : null;
  const effect = !decision ? "適用を停止中" : decision.status === "allowed" ? "適用中・通常運用"
    : decision.status === "mobile_maintenance" ? "適用中・メンテナンス"
    : decision.status === "mobile_update_required" ? "適用中・必須更新" : "有効なポリシーがなく、アプリからの通信を停止中";
  return `<section class="status"><h2>現在の状態</h2><dl>
<dt>サーバーの適用</dt><dd>${effect}</dd><dt>保存済みモード</dt><dd>${modeLabel(policy?.mode)}</dd>
<dt>有効期限</dt><dd>${formatTime(policy?.expiresAt)}（日本時間）</dd>
<dt>リビジョン</dt><dd>${snapshot?.currentRevision ?? 0}</dd></dl></section>`;
}

async function audit(db: D1Database) {
  const { results } = await db.prepare(`
    SELECT revision, changed_at, actor, reason, json_extract(policy_json, '$.mode') AS mode
    FROM mobile_release_policy_revisions ORDER BY revision DESC LIMIT 10
  `).all<AuditEntry>();
  if (!results.length) return "<section><h2>変更履歴</h2><p>変更はまだありません。</p></section>";
  return `<section><h2>直近の変更</h2><div class="audit"><table><thead><tr>
<th scope="col">日時（日本時間）</th><th scope="col">設定</th><th scope="col">変更理由・管理者</th></tr></thead><tbody>
${results.map(row => `<tr><td>${formatTime(row.changed_at)}</td><td>${modeLabel(row.mode)} · ${row.revision}</td>
<td>${escapeHtml(row.reason)}<br>${escapeHtml(row.actor)}</td></tr>`).join("")}
</tbody></table></div></section>`;
}

function input(name: string, value: unknown) {
  return `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
}

async function dashboard(db: D1Database, enabled: boolean) {
  const now = Date.now();
  const [snapshot, history] = await Promise.all([readMobileReleasePolicy(db), audit(db)]);
  return render("モバイル運用", `${currentState(snapshot, enabled, now)}
<section><h2>運用を変更</h2><form method="post">
${input("expectedRevision", snapshot?.currentRevision ?? 0)}
<fieldset><legend>モード</legend>
<label class="option"><input type="radio" name="mode" value="normal" checked required> 通常運用</label>
<label class="option"><input type="radio" name="mode" value="maintenance"> メンテナンス</label></fieldset>
<label for="expiresAt">有効期限（日本時間）</label>
<input id="expiresAt" name="expiresAt" type="datetime-local" value="${localTime(now + 60 * 60_000)}" required>
<label for="reason">変更理由</label><textarea id="reason" name="reason" maxlength="500" rows="3" required></textarea>
<button type="submit" name="step" value="preview">変更内容を確認</button>
</form></section>${history}`);
}

function parseForm(form: FormData): ConsoleChange | null {
  const mode = form.get("mode");
  const expiry = form.get("expiresAt");
  const reason = form.get("reason");
  const revision = form.get("expectedRevision");
  if ((mode !== "normal" && mode !== "maintenance") || typeof expiry !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(expiry) || typeof reason !== "string"
    || !reason.trim() || reason.length > 500 || typeof revision !== "string" || !/^(0|[1-9]\d*)$/.test(revision)) return null;
  const expectedRevision = Number(revision);
  const expiresAt = Date.parse(expiry + "+09:00");
  if (!Number.isSafeInteger(expectedRevision) || !Number.isFinite(expiresAt) || localTime(expiresAt) !== expiry) return null;
  return { expectedRevision, reason: reason.trim(), settings: { mode, expiresAt } };
}

function preview(change: ConsoleChange, operationId: string, reviewedEnabled: boolean, uncertain = false) {
  const { expectedRevision, settings, reason } = change;
  return render(uncertain ? "変更結果を確認" : "変更内容を確認", `
<section class="status"><h2>${modeLabel(settings.mode)}</h2>
${uncertain ? '<p class="notice">保存結果を確認できませんでした。同じ内容で再試行すると、保存済みの場合は同じ結果を返します。</p>' : ""}
<dl><dt>対象</dt><dd>iOS・Android</dd><dt>有効期限</dt><dd>${formatTime(settings.expiresAt)}（日本時間）</dd>
<dt>変更理由</dt><dd>${escapeHtml(reason)}</dd><dt>変更前のリビジョン</dt><dd>${expectedRevision}</dd></dl></section>
<section><h2>利用者への影響</h2>
<p>${reviewedEnabled ? "" : "確認時点ではサーバーの適用を停止中でした。この操作は設定を保存します。"}
${settings.mode === "maintenance" ? "適用中はスマホからの連携、端末管理、送信、受信状況の確認が停止します。ブラウザーでは受信済みの内容を確認できます。" : "有効期限まで、運用ポリシーによる通信停止を解除します。"}</p>
<p>適用中に期限が切れると、アプリからの通信は停止します。再開するには、有効な通常運用の設定を公開してください。</p>
<form method="post">${input("operationId", operationId)}${input("expectedRevision", expectedRevision)}
${input("reviewedEnforcement", reviewedEnabled ? "enabled" : "disabled")}
${input("mode", settings.mode)}${input("expiresAt", localTime(settings.expiresAt))}${input("reason", reason)}
<button type="submit" name="step" value="publish">${uncertain ? "同じ変更を確認・再試行" : "確認して公開"}</button>
<a href="?">最新状態に戻る</a></form></section>`, uncertain ? 503 : 200);
}

export function acceptsReleaseConsole(request: Request) {
  return (request.headers.get("accept") ?? "").split(",").some(part => {
    const [type, ...parameters] = part.split(";").map(value => value.trim().toLowerCase());
    const quality = parameters.find(value => /^q\s*=/.test(value));
    return type === "text/html" && (!quality || Number(quality.split("=")[1]) > 0);
  });
}

export async function handleReleaseConsole(request: Request, db: D1Database, actor: string, enabled: boolean) {
  if (request.method === "GET") return dashboard(db, enabled);
  const form = await request.formData();
  const change = parseForm(form);
  if (!change) return render("入力を確認", '<section><p>日時、変更理由、モードを確認してください。</p><a href="?">最新状態に戻る</a></section>', 400);
  if (form.get("step") === "preview") {
    if (change.settings.expiresAt <= Date.now()) return render("有効期限を確認", '<section><p>現在より後の時刻を入力してください。</p><a href="?">入力に戻る</a></section>', 400);
    return preview(change, crypto.randomUUID(), enabled);
  }
  const operationId = form.get("operationId");
  const reviewedEnforcement = form.get("reviewedEnforcement");
  if (form.get("step") !== "publish" || typeof operationId !== "string" || !/^[0-9a-f-]{36}$/.test(operationId)
    || (reviewedEnforcement !== "enabled" && reviewedEnforcement !== "disabled")) {
    return render("変更を確認", '<section><p>変更内容の確認画面から公開してください。</p><a href="?">最新状態に戻る</a></section>', 400);
  }
  const reviewedEnabled = reviewedEnforcement === "enabled";
  const sameEnforcement = reviewedEnabled === enabled;
  try {
    const result = await publishMobileReleasePolicy(db, { ...change, operationId, actor }, Date.now(), sameEnforcement);
    if (result.status === "committed") {
      return new Response(null, { status: 303, headers: { location: new URL(request.url).pathname, "cache-control": "no-store" } });
    }
    if (result.status === "conflict" && !sameEnforcement) {
      return render("サーバーの適用状態が変わりました", '<section><p>現在の適用状態と変更内容をもう一度確認してください。</p><a href="?">最新状態を表示</a></section>', 409);
    }
    return result.status === "conflict"
      ? render("別の変更が反映されました", '<section><p>最新の設定を読み直してから、必要な変更をもう一度確認してください。</p><a href="?">最新状態を表示</a></section>', 409)
      : render("変更を公開できません", '<section><p>有効期限と変更内容を確認してください。</p><a href="?">最新状態に戻る</a></section>', 400);
  } catch {
    return preview(change, operationId, reviewedEnabled, true);
  }
}
