import { originOf, verifiedOperator, type MobileReleaseAdminEnv } from "./mobile-release-admin";
import { invitationDigest, issuePairInvitation, revokePairInvitation } from "./pair-invitation-store";

export const PAIR_INVITATION_ADMIN_PATH = "/api/admin/pair-invitations";

const operationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function invitationConsole(status = 200, message = "", invitation?: string, retryOperation?: string, retryRevocation = false): Response {
  const nonce = crypto.randomUUID();
  const result = invitation ? `<p>招待コードを利用者に共有してください。有効期限は発行から15分です。</p><p><code>${invitation}</code></p>` : "";
  return new Response(`<!doctype html><html lang="ja"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>QRの招待を管理</title>
    <style nonce="${nonce}">
      :root{font:normal 16px/1.6 system-ui;color-scheme:light dark}body{margin:0}main{max-width:34rem;margin:auto;padding:2rem 1rem}
      h1{line-height:1.2}section,form{margin-block:1.5rem}label{display:block}input,button{box-sizing:border-box;min-height:44px;padding:.5rem .75rem;font:inherit}
      input{width:100%;max-width:24rem;margin:.5rem 0}code{overflow-wrap:anywhere;font-size:1.1rem}button{display:block}
    </style></head><body><main><h1>QRの招待を管理</h1>
    ${message ? `<p role="status">${message}</p>` : ""}${result}
    ${retryRevocation ? "" : `<section aria-label="招待を発行"><form method="post">
      <input type="hidden" name="operationId" value="${retryOperation ?? crypto.randomUUID()}">
      <button type="submit">${retryOperation ? "同じ操作を再確認" : "招待を発行"}</button>
    </form></section>`}
    <section aria-label="招待を取り消す"><form method="post">
      <label for="revoke-invitation">取り消す招待コード</label>
      <input id="revoke-invitation" type="password" name="invitation" minlength="43" maxlength="43" required autocomplete="off">
      <button type="submit">招待を取り消す</button>
    </form></section>${retryOperation || retryRevocation ? `<p><a href="${PAIR_INVITATION_ADMIN_PATH}">招待の管理画面に戻る</a></p>` : ""}
    </main></body></html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; style-src 'nonce-${nonce}'`,
    },
  });
}

export async function handlePairInvitationAdmin(
  request: Request,
  env: MobileReleaseAdminEnv,
  json: (data: unknown, status?: number) => Response,
  limitBody: (request: Request) => Promise<Request | Response>,
): Promise<Response> {
  const origin = originOf(env.MOBILE_RELEASE_ADMIN_ORIGIN);
  if (!origin || new URL(request.url).origin !== origin) return json({ error: "not_found" }, 404);
  if (!await verifiedOperator(request, env)) return json({ error: "forbidden" }, 403);
  if (request.method === "GET") return invitationConsole();
  if (request.method !== "POST" && request.method !== "DELETE") {
    const response = json({ error: "method_not_allowed" }, 405);
    response.headers.set("Allow", "GET, POST, DELETE");
    return response;
  }
  if (request.headers.get("origin") !== origin) return json({ error: "forbidden_origin" }, 403);
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const form = request.method === "POST" && mediaType === "application/x-www-form-urlencoded";
  if (!form && mediaType !== "application/json") return json({ error: "unsupported_media_type" }, 415);
  if (!request.body) return json({ error: "invalid_request" }, 400);

  let formOperationId: string | undefined;
  let retryRevocation = false;
  try {
    const bounded = await limitBody(request);
    if (bounded instanceof Response) return bounded;
    if (form) {
      const fields = await bounded.formData();
      const value = fields.get("invitation");
      if (value !== null) {
        const digest = await invitationDigest(value);
        if (!digest) return invitationConsole(400, "招待コードを確認してください。");
        retryRevocation = true;
        await revokePairInvitation(env.DB, digest);
        return invitationConsole(200, "未使用の招待があれば取り消しました。");
      }
      const operationId = fields.get("operationId");
      if (typeof operationId !== "string" || !operationPattern.test(operationId)) {
        return invitationConsole(400, "画面を開き直してください。");
      }
      formOperationId = operationId.toLowerCase();
      const issued = await issuePairInvitation(env.DB, formOperationId);
      return issued ? invitationConsole(201, "招待を発行しました。", issued.invitation)
        : invitationConsole(409, "同じ操作で発行済みのコードは再表示できません。受け取れなかった場合は15分待ち、同じ操作を再確認してください。", undefined, formOperationId);
    }
    const input = await bounded.json<unknown>().catch(() => null);
    if (!input || typeof input !== "object") return json({ error: "invalid_request" }, 400);
    if (request.method === "DELETE") {
      const digest = "invitation" in input ? await invitationDigest(input.invitation) : null;
      if (!digest) return json({ error: "invalid_request" }, 400);
      await revokePairInvitation(env.DB, digest);
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    if (!("operationId" in input) || typeof input.operationId !== "string" || !operationPattern.test(input.operationId)) {
      return json({ error: "invalid_request" }, 400);
    }
    const issued = await issuePairInvitation(env.DB, input.operationId.toLowerCase());
    return issued ? json(issued, 201) : json({ error: "pair_invitation_unavailable" }, 409);
  } catch {
    return form ? invitationConsole(503, retryRevocation
      ? "取り消しの結果を確認できません。同じ招待コードを入力して、もう一度取り消してください。"
      : "招待の処理結果を確認できません。時間をおいてから同じ操作を確認してください。", undefined, formOperationId, retryRevocation)
      : json({ error: "pair_invitation_unavailable" }, 503);
  }
}
