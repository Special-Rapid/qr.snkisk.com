import { code, deliverToDesktop, eventId, value } from "./fixture-desktop.mts";

const receiverId = "local-228";
const token = "synthetic-mobile";
const attemptId = "sample-attempt";
const label = "Fixture PC";
const phrase = "BLUE RIVER";
const base = "/api/v1/pairs/" + code;
const target = { code, eventId, label };
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function createPeer() {
  let state: "idle" | "requested" | "confirming" | "paired" | "revoked" = "idle";
  let receipt: "none" | "pending" | "acknowledged" = "none";
  let busy = false;
  const steps: string[] = [];

  function status() {
    return { code, receiverId, attemptId, phrase, peerLabel: label,
      status: state === "requested" || state === "confirming" ? "pending" : state,
      selfConfirmed: state === "paired" || state === "confirming", peerConfirmed: state === "paired" };
  }
  function report() {
    const delivered = receipt === "acknowledged";
    return { total: 1, acknowledged: Number(delivered), pending: Number(!delivered), expired: 0,
      handoffs: [{ ...target, status: receipt }] };
  }

  async function handle(method: string, path: string, body: unknown, headers: Headers) {
    const fail = (status: number, error: string) => Response.json({ error }, { status });
    if (!isRecord(body)) return fail(400, "invalid");
    const signed = headers.get("authorization") === "Bearer " + token;
    const post = method === "POST";
    const get = method === "GET";
    if (post && path === "/api/v1/pairs/ZZ9ZZZ9Z/claim") {
      steps.push("expired");
      return fail(410, "expired");
    }
    if (post && path === base + "/claim" && typeof body['label'] === "string") {
      if (state !== "idle" && state !== "revoked") return fail(409, "already_claimed");
      state = "requested";
      receipt = "none";
      steps.push("claimed");
      return Response.json({ ...status(), token, role: "mobile", expiresAt: Date.now() + 300_000 });
    }
    if (get && path === base + "/status" && signed && headers.get("x-qr-role") === "mobile" &&
        headers.get("x-qr-pair-attempt") === attemptId) {
      if (steps.at(-1) !== "status") steps.push("status");
      if (state === "confirming") {
        state = "paired";
        steps.push("paired");
      }
      return Response.json(status());
    }
    if (post && body['role'] === "mobile" && body['token'] === token && body['attemptId'] === attemptId) {
      if (path === base + "/confirm" && state === "requested") {
        state = "confirming";
        steps.push("confirmed");
        return Response.json(status());
      }
      if (path === base + "/revoke" && state === "paired") {
        state = "revoked";
        steps.push("revoked");
        return Response.json(status());
      }
    }
    if (!signed) return fail(401, "unauthorized");
    if (post && path === "/api/v1/mobile/label") return Response.json({ ok: true });
    if (get && path === "/api/v1/mobile/devices") {
      const devices = state === "paired" ? [{ id: code, attemptId, label, createdAt: 1_700_000_000_000 }] : [];
      const step = devices.length ? "device" : "empty";
      if (steps.at(-1) !== step) steps.push(step);
      return Response.json({ devices, deviceCount: devices.length });
    }
    if (state !== "paired") return fail(409, "not_paired");
    if (post && path === "/api/v1/handoffs" && body['data'] === value && receipt === "none") {
      receipt = "pending";
      steps.push("sent");
      return Response.json(report());
    }
    if (post && path === "/api/v1/handoffs/status" && receipt !== "none") {
      const targets: unknown = body['handoffs'];
      if (!Array.isArray(targets) || targets.length !== 1) return fail(400, "invalid");
      const item: unknown = targets[0];
      if (!isRecord(item) || item['code'] !== code || item['eventId'] !== eventId) return fail(400, "invalid");
      const reply = report();
      if (receipt === "pending" && !busy) {
        busy = true;
        steps.push("pending");
        try {
          if (await deliverToDesktop() === item['eventId']) {
            receipt = "acknowledged";
            steps.push("desktop-ack");
          }
        } finally {
          busy = false;
        }
      } else if (receipt === "acknowledged") {
        steps.push("acknowledged");
      }
      return Response.json(reply);
    }
    return fail(400, "invalid");
  }
  return { handle, steps };
}
