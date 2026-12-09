CREATE TABLE mobile_release_policy_revisions (
  revision INTEGER PRIMARY KEY CHECK (revision > 0),
  policy_json TEXT NOT NULL CHECK (json_valid(policy_json)),
  operation_id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE TRIGGER mobile_release_policy_no_replace
BEFORE INSERT ON mobile_release_policy_revisions
WHEN EXISTS (
  SELECT 1 FROM mobile_release_policy_revisions
  WHERE revision = NEW.revision OR operation_id = NEW.operation_id
)
BEGIN
  SELECT RAISE(ABORT, 'release policy history is append-only');
END;

CREATE TRIGGER mobile_release_policy_no_update
BEFORE UPDATE ON mobile_release_policy_revisions
BEGIN
  SELECT RAISE(ABORT, 'release policy history is append-only');
END;

CREATE TRIGGER mobile_release_policy_no_delete
BEFORE DELETE ON mobile_release_policy_revisions
BEGIN
  SELECT RAISE(ABORT, 'release policy history is append-only');
END;
