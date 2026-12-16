export type VerifiedMobileRelease = {
  platform: "ios" | "android";
  version: string;
};

type ReleasePolicySnapshot = {
  currentRevision: number;
  policy: unknown;
};

type ReleaseDecision =
  | { status: "allowed"; revision: number }
  | { status: "mobile_maintenance" | "mobile_update_required"; revision: number }
  | { status: "mobile_release_policy_unavailable" };

type ReleaseVersion = [number, number, number];

function parseVersion(value: unknown): ReleaseVersion | null {
  if (typeof value !== "string") return null;
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(value);
  if (!match || match[0] !== value) return null;
  const version: ReleaseVersion = [Number(match[1]), Number(match[2]), Number(match[3])];
  return version.every(Number.isSafeInteger) ? version : null;
}

function meetsMinimum(release: ReleaseVersion, minimum: ReleaseVersion): boolean {
  for (const [index, component] of release.entries()) {
    const required = minimum[index];
    if (required === undefined) return false;
    if (component !== required) return component > required;
  }
  return true;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** The caller supplies the current policy from the authoritative store and a release verified for this request. */
export function evaluateMobileRelease(
  snapshot: ReleasePolicySnapshot | null,
  release: VerifiedMobileRelease | null,
  now: number,
): ReleaseDecision {
  const policy = readRecord(snapshot?.policy);
  const revision = snapshot?.currentRevision;
  if (!policy || policy['schemaVersion'] !== 1
    || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
    || policy['revision'] !== revision
    || typeof policy['expiresAt'] !== "number" || !Number.isSafeInteger(policy['expiresAt'])
    || !Number.isSafeInteger(now) || policy['expiresAt'] <= now) {
    return { status: "mobile_release_policy_unavailable" };
  }

  if (policy['mode'] === "normal" || policy['mode'] === "maintenance") {
    if (policy['minimumVersions'] !== undefined) return { status: "mobile_release_policy_unavailable" };
    return { status: policy['mode'] === "normal" ? "allowed" : "mobile_maintenance", revision };
  }
  if (policy['mode'] !== "update_required") return { status: "mobile_release_policy_unavailable" };

  const minima = readRecord(policy['minimumVersions']);
  if (!minima) return { status: "mobile_release_policy_unavailable" };
  const iosMinimum = minima['ios'] === null ? null : parseVersion(minima['ios']);
  const androidMinimum = minima['android'] === null ? null : parseVersion(minima['android']);
  if ((minima['ios'] !== null && !iosMinimum) || (minima['android'] !== null && !androidMinimum)
    || (!iosMinimum && !androidMinimum)) {
    return { status: "mobile_release_policy_unavailable" };
  }

  const version = parseVersion(release?.version);
  if (!release || !version || (release.platform !== "ios" && release.platform !== "android")) {
    return { status: "mobile_update_required", revision };
  }
  const minimum = release.platform === "ios" ? iosMinimum : androidMinimum;
  return { status: !minimum || meetsMinimum(version, minimum) ? "allowed" : "mobile_update_required", revision };
}
