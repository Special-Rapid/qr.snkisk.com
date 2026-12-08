import { describe, expect, it } from "vitest";
import { evaluateMobileRelease } from "../src/mobile-release-policy";

const now = 1000;
const normal = { schemaVersion: 1, revision: 5, expiresAt: 2000, mode: "normal" };
const requiringUpdate = {
  ...normal,
  mode: "update_required",
  minimumVersions: { ios: "1.10.2", android: null },
};

describe("mobile release policy", () => {
  it("allows legacy mobile requests in normal mode and pauses both platforms in maintenance", () => {
    expect(evaluateMobileRelease({ currentRevision: 5, policy: normal }, null, now))
      .toEqual({ status: "allowed", revision: 5 });
    const maintenance = { currentRevision: 5, policy: { ...normal, mode: "maintenance" } };
    expect(evaluateMobileRelease(maintenance, null, now))
      .toEqual({ status: "mobile_maintenance", revision: 5 });
    expect(evaluateMobileRelease(maintenance, { platform: "android", version: "2.0.0" }, now))
      .toEqual({ status: "mobile_maintenance", revision: 5 });
  });

  it("applies the configured platform threshold numerically and requires a verified release", () => {
    const snapshot = { currentRevision: 5, policy: requiringUpdate };
    expect(evaluateMobileRelease(snapshot, { platform: "ios", version: "1.9.99" }, now).status)
      .toBe("mobile_update_required");
    expect(evaluateMobileRelease(snapshot, { platform: "ios", version: "1.10.2" }, now).status)
      .toBe("allowed");
    expect(evaluateMobileRelease(snapshot, { platform: "ios", version: "1.11.0" }, now).status)
      .toBe("allowed");
    expect(evaluateMobileRelease(snapshot, { platform: "android", version: "1.0.0" }, now).status)
      .toBe("allowed");
    expect(evaluateMobileRelease(snapshot, null, now).status)
      .toBe("mobile_update_required");
  });

  it("keeps an absent, stale, expired, malformed or conflicting policy out of service", () => {
    const cases = [
      null,
      { currentRevision: 6, policy: normal },
      { currentRevision: 5, policy: { ...normal, expiresAt: now } },
      { currentRevision: 5, policy: { ...normal, mode: "unrecognized" } },
      { currentRevision: 5, policy: { ...normal, minimumVersions: requiringUpdate.minimumVersions } },
      { currentRevision: 5, policy: { ...requiringUpdate, minimumVersions: { ios: "1.10.2\n", android: null } } },
    ];
    for (const snapshot of cases) {
      expect(evaluateMobileRelease(snapshot, null, now))
        .toEqual({ status: "mobile_release_policy_unavailable" });
    }
  });
});
