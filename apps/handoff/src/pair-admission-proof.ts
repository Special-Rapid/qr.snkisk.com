import { hashToken } from "./protocol";

export const pairAdmissionProofAction = "qr_pairing";
const proofLifetimeMs = 5 * 60 * 1000;
const siteverifyTimeoutMs = 5_000;
const maximumTokenLength = 2_048;
const futureClockToleranceMs = 5_000;

export type VerifiedPairAdmissionProof = { status: "verified"; digest: string; expiresAt: number };

export type PairAdmissionProofResult =
  | VerifiedPairAdmissionProof
  | { status: "invalid" }
  | { status: "unavailable" };

type SiteverifyResult = {
  success?: boolean;
  hostname?: string;
  action?: string;
  challenge_ts?: string;
  "error-codes"?: string[];
};

export function hasPairAdmissionProof(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximumTokenLength;
}

export async function verifyPairAdmissionProof(
  token: unknown,
  config: { secret: string; hostname: string },
  now = Date.now,
  request = fetch,
): Promise<PairAdmissionProofResult> {
  if (!config.secret || !config.hostname) return { status: "unavailable" };
  if (!hasPairAdmissionProof(token)) return { status: "invalid" };

  let result: SiteverifyResult | null;
  try {
    const response = await request("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret: config.secret, response: token }),
      // Workers at this compatibility date require manual mode to reject redirects.
      redirect: "manual",
      signal: AbortSignal.timeout(siteverifyTimeoutMs),
    });
    if (!response.ok) return { status: "unavailable" };
    result = await response.json<SiteverifyResult | null>();
  } catch {
    return { status: "unavailable" };
  }
  if (!result || typeof result.success !== "boolean") return { status: "unavailable" };
  if (!result.success) {
    const codes = result["error-codes"];
    if (Array.isArray(codes) && codes.some(code => code === "internal-error" || code === "invalid-input-secret" || code === "missing-input-secret")) {
      return { status: "unavailable" };
    }
    return { status: "invalid" };
  }
  if (result.hostname !== config.hostname || result.action !== pairAdmissionProofAction) return { status: "invalid" };
  const timestamp = typeof result.challenge_ts === "string" ? Date.parse(result.challenge_ts) : NaN;
  const checkedAt = now();
  const expiresAt = timestamp + proofLifetimeMs;
  if (!Number.isFinite(timestamp) || timestamp > checkedAt + futureClockToleranceMs || expiresAt <= checkedAt) return { status: "invalid" };
  return { status: "verified", digest: await hashToken(token), expiresAt };
}
