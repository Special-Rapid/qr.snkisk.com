import { evaluateMobileRelease } from "./mobile-release-policy";

export type PolicySettings = {
  expiresAt: number;
} & (
  | { mode: "normal" | "maintenance" }
  | { mode: "update_required"; minimumVersions: { ios: string | null; android: string | null } }
);

type PolicyChange = {
  expectedRevision: number;
  operationId: string;
  actor: string;
  reason: string;
  settings: PolicySettings;
};

type ChangeResult =
  | { status: "committed"; revision: number }
  | { status: "invalid" | "conflict" };

type PolicyRow = { revision: number; policy_json: string };
type AuditRow = PolicyRow & { actor: string; reason: string };

export async function readMobileReleasePolicy(db: D1Database) {
  const row = await db.prepare(
    "SELECT revision, policy_json FROM mobile_release_policy_revisions ORDER BY revision DESC LIMIT 1",
  ).first<PolicyRow>();
  return row ? { currentRevision: row.revision, policy: JSON.parse(row.policy_json) as unknown } : null;
}

/** The protected admin handler supplies the verified actor and confirmed settings. */
export async function publishMobileReleasePolicy(
  db: D1Database,
  change: PolicyChange,
  now: number,
  allowNewRevision = true,
): Promise<ChangeResult> {
  const { expectedRevision, operationId, actor, reason, settings } = change;
  const revision = expectedRevision + 1;
  if (expectedRevision < 0 || !Number.isSafeInteger(expectedRevision) || !Number.isSafeInteger(revision)
    || !operationId.trim() || operationId.length > 128
    || !actor.trim() || actor.length > 256
    || !reason.trim() || reason.length > 500) {
    return { status: "invalid" };
  }

  const policy = {
    schemaVersion: 1,
    revision,
    expiresAt: settings.expiresAt,
    mode: settings.mode,
    ...(settings.mode === "update_required" ? {
      minimumVersions: { ios: settings.minimumVersions.ios, android: settings.minimumVersions.android },
    } : {}),
  };
  const policyJson = JSON.stringify(policy);
  const prior = () => db.prepare(`
    SELECT revision, policy_json, actor, reason
    FROM mobile_release_policy_revisions WHERE operation_id = ?
  `).bind(operationId).first<AuditRow>();
  const priorResult = (row: AuditRow): ChangeResult =>
    row.revision === revision && row.policy_json === policyJson && row.actor === actor && row.reason === reason
      ? { status: "committed", revision }
      : { status: "conflict" };

  const previous = await prior();
  if (previous) return priorResult(previous);
  if (!allowNewRevision) return { status: "conflict" };

  const decision = evaluateMobileRelease({ currentRevision: revision, policy }, null, now);
  if (decision.status === "mobile_release_policy_unavailable") return { status: "invalid" };

  const inserted = await db.prepare(`
    INSERT INTO mobile_release_policy_revisions (revision, policy_json, operation_id, actor, reason, changed_at)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE COALESCE((SELECT MAX(revision) FROM mobile_release_policy_revisions), 0) = ?
      AND NOT EXISTS (SELECT 1 FROM mobile_release_policy_revisions WHERE operation_id = ?)
    RETURNING revision
  `).bind(revision, policyJson, operationId, actor, reason, now, expectedRevision, operationId).first<{ revision: number }>();
  if (inserted) return { status: "committed", revision: inserted.revision };

  const concurrentRetry = await prior();
  return concurrentRetry ? priorResult(concurrentRetry) : { status: "conflict" };
}
