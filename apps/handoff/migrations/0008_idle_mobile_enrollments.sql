ALTER TABLE receivers ADD COLUMN unlinked_at INTEGER;

UPDATE receivers AS r
SET unlinked_at = MAX(r.created_at, COALESCE((
  SELECT MAX(p.revoked_at) FROM pairings p WHERE p.mobile_receiver_id = r.id
), r.created_at))
WHERE r.kind = 'mobile' AND r.revoked_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM pairings p WHERE p.mobile_receiver_id = r.id AND p.revoked_at IS NULL);

CREATE TABLE mobile_enrollment_retention (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  legacy_claims_closed INTEGER NOT NULL DEFAULT 0 CHECK (legacy_claims_closed IN (0, 1)),
  legacy_drained_at INTEGER NOT NULL DEFAULT 0 CHECK (legacy_drained_at >= 0),
  activated_at INTEGER NOT NULL DEFAULT 0 CHECK (activated_at >= 0),
  CHECK (legacy_drained_at = 0 OR legacy_claims_closed = 1),
  CHECK (enabled = 0 OR (legacy_drained_at > 0 AND activated_at >= legacy_drained_at))
);

INSERT INTO mobile_enrollment_retention (singleton) VALUES (1);

CREATE INDEX idx_receivers_mobile_unlinked ON receivers(unlinked_at, id)
WHERE kind = 'mobile' AND revoked_at IS NULL AND unlinked_at IS NOT NULL;

CREATE INDEX idx_retired_pair_receipts_mobile ON retired_pair_receipts(mobile_id);

CREATE TRIGGER mobile_record_unlinked_after_insert
AFTER INSERT ON receivers WHEN NEW.kind = 'mobile' AND NEW.revoked_at IS NULL
BEGIN
  UPDATE receivers SET unlinked_at = NEW.created_at WHERE id = NEW.id;
END;

CREATE TRIGGER pair_clear_mobile_unlinked_after_insert
AFTER INSERT ON pairings WHEN NEW.revoked_at IS NULL
BEGIN
  UPDATE receivers SET unlinked_at = NULL WHERE id = NEW.mobile_receiver_id AND kind = 'mobile';
END;

CREATE TRIGGER pair_record_mobile_unlinked_after_revoke
AFTER UPDATE OF revoked_at ON pairings WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE receivers
  SET unlinked_at = MAX(created_at, COALESCE((
    SELECT MAX(p.revoked_at) FROM pairings p WHERE p.mobile_receiver_id = NEW.mobile_receiver_id
  ), created_at))
  WHERE id = NEW.mobile_receiver_id AND kind = 'mobile'
    AND NOT EXISTS (SELECT 1 FROM pairings p WHERE p.mobile_receiver_id = NEW.mobile_receiver_id AND p.revoked_at IS NULL);
END;
