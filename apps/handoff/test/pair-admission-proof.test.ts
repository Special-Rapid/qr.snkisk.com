import { requiredValue } from "./required-value";
import { expect, it, vi } from "vitest";
import { pairAdmissionProofAction, verifyPairAdmissionProof } from "../src/pair-admission-proof";
import { hashToken } from "../src/protocol";

const now = Date.parse("2026-12-04T10:00:00Z");
const config = { secret: "local-fixture-secret", hostname: "pairing.example.test" };
const proof = "local-fixture-proof";
const successful = {
  success: true,
  hostname: config.hostname,
  action: pairAdmissionProofAction,
  challenge_ts: "2026-12-04T09:59:00Z",
};

it("verifies an ordinary proof and returns its bound digest and expiry", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(successful));
  await expect(verifyPairAdmissionProof(proof, config, () => now, request)).resolves.toEqual({
    status: "verified", digest: await hashToken(proof), expiresAt: Date.parse("2026-12-04T10:04:00Z"),
  });
  expect(request).toHaveBeenCalledOnce();
  expect(new Request(...requiredValue(request.mock.calls[0])).redirect).toBe("manual");
});

it("rejects absent or oversized proof before contacting the verifier", async () => {
  const request = vi.fn<typeof fetch>();
  for (const invalid of [undefined, "", "x".repeat(2049)]) {
    await expect(verifyPairAdmissionProof(invalid, config, () => now, request)).resolves.toEqual({ status: "invalid" });
  }
  expect(request).not.toHaveBeenCalled();
});

it("rejects proof for a different site or action and proof outside the time window", async () => {
  for (const data of [
    { hostname: "elsewhere.example.test" }, { action: "another_action" },
    { challenge_ts: "2026-12-04T09:55:00Z" }, { challenge_ts: "2026-12-04T10:00:06Z" }, { challenge_ts: null },
  ]) {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...successful, ...data }));
    await expect(verifyPairAdmissionProof(proof, config, () => now, request)).resolves.toEqual({ status: "invalid" });
  }
});

it("treats upstream failures and missing configuration as unavailable", async () => {
  for (const response of [
    Response.redirect("https://redirect-target.example.test/", 307),
    new Response(null, { status: 503 }), new Response("not JSON"), Response.json(null),
    Response.json({ success: false, "error-codes": ["internal-error"] })]) {
    const request = vi.fn<typeof fetch>().mockResolvedValue(response);
    await expect(verifyPairAdmissionProof(proof, config, () => now, request)).resolves.toEqual({ status: "unavailable" });
  }
  const request = vi.fn<typeof fetch>();
  await expect(verifyPairAdmissionProof(proof, { ...config, secret: "" }, () => now, request)).resolves.toEqual({ status: "unavailable" });
  expect(request).not.toHaveBeenCalled();
});
