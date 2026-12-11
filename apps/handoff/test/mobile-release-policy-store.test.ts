import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import migration from "../migrations/0009_mobile_release_policy.sql?raw";
import { readMobileReleasePolicy, publishMobileReleasePolicy } from "../src/mobile-release-policy-store";
import { evaluateMobileRelease } from "../src/mobile-release-policy";

it("publishes one audited revision per decision and preserves history across conflicts and rollback", async () => {
  const db = env.DB;
  const statements = migration.trim().split(/;\n\n/);
  await db.batch(statements.map(sql => db.prepare(sql)));
  expect(await readMobileReleasePolicy(db)).toBeNull();

  const first = {
    expectedRevision: 0,
    operationId: "normal-start",
    actor: "fixture-operator",
    reason: "Start the release policy",
    settings: { mode: "normal" as const, expiresAt: 2000 },
  };
  expect(await publishMobileReleasePolicy(db, first, 1000)).toEqual({ status: "committed", revision: 1 });

  const maintenance = {
    ...first,
    expectedRevision: 1,
    operationId: "maintenance",
    reason: "Pause mobile work",
    settings: { mode: "maintenance" as const, expiresAt: 2000 },
  };
  const competing = { ...maintenance, operationId: "competing", reason: "A separate attempt" };
  const results = await Promise.all([publishMobileReleasePolicy(db, maintenance, 1001), publishMobileReleasePolicy(db, competing, 1001)]);
  const winner = results[0].status === "committed" ? maintenance : competing;
  expect(results).toContainEqual({ status: "committed", revision: 2 });
  expect(results).toContainEqual({ status: "conflict" });
  expect(evaluateMobileRelease(await readMobileReleasePolicy(db), null, 1001).status).toBe("mobile_maintenance");

  const rollback = { ...first, expectedRevision: 2, operationId: "rollback", reason: "Restore normal operation" };
  expect(await publishMobileReleasePolicy(db, rollback, 1002)).toEqual({ status: "committed", revision: 3 });
  expect(await publishMobileReleasePolicy(db, winner, 2100)).toEqual({ status: "committed", revision: 2 });
  expect(await publishMobileReleasePolicy(db, { ...winner, reason: "Different content" }, 1003)).toEqual({ status: "conflict" });
  expect(await publishMobileReleasePolicy(db, { ...first, expectedRevision: 3, operationId: "expired" }, 2100)).toEqual({ status: "invalid" });
  expect(evaluateMobileRelease(await readMobileReleasePolicy(db), null, 1003)).toEqual({ status: "allowed", revision: 3 });

  const history = await db.prepare("SELECT revision, actor, reason FROM mobile_release_policy_revisions ORDER BY revision").all();
  expect(history.results).toEqual([
    { revision: 1, actor: first.actor, reason: first.reason },
    { revision: 2, actor: winner.actor, reason: winner.reason },
    { revision: 3, actor: rollback.actor, reason: rollback.reason },
  ]);
  const replace = (revision: number, operationId: string) => db.prepare(`
    INSERT OR REPLACE INTO mobile_release_policy_revisions (revision, policy_json, operation_id, actor, reason, changed_at)
    VALUES (?, '{}', ?, 'fixture-operator', 'rewrite', 1004)
  `).bind(revision, operationId).run();
  await expect(replace(1, "replace-by-revision")).rejects.toThrow("history is append-only");
  await expect(replace(4, first.operationId)).rejects.toThrow("history is append-only");
  await expect(db.prepare("UPDATE mobile_release_policy_revisions SET reason = 'rewrite' WHERE revision = 1").run())
    .rejects.toThrow("history is append-only");
  await expect(db.prepare("DELETE FROM mobile_release_policy_revisions WHERE revision = 1").run())
    .rejects.toThrow("history is append-only");
});
