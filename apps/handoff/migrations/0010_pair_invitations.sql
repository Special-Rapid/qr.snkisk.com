CREATE TABLE pair_invitation_policy (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1))
);

INSERT INTO pair_invitation_policy (singleton) VALUES (1);

CREATE TABLE pair_invitation_slots (
  id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 64),
  digest TEXT UNIQUE,
  operation_id TEXT UNIQUE,
  expires_at INTEGER,
  CHECK (digest IS NULL OR length(digest) = 64),
  CHECK ((digest IS NULL AND operation_id IS NULL AND expires_at IS NULL)
      OR (operation_id IS NOT NULL AND expires_at IS NOT NULL AND expires_at > 0))
);

WITH RECURSIVE slots(id) AS (
  SELECT 1
  UNION ALL SELECT id + 1 FROM slots WHERE id < 64
)
INSERT INTO pair_invitation_slots (id) SELECT id FROM slots;

ALTER TABLE pair_admission_slots ADD COLUMN invitation_digest TEXT;
ALTER TABLE pair_admission_slots ADD COLUMN invited_generation INTEGER;

-- SQLite runs the trigger within the actual reservation statement. Failure to
-- consume an invitation aborts the reservation, including a containing D1 batch.
CREATE TRIGGER pair_invitation_consume_on_reservation
AFTER UPDATE OF receiver_id ON pair_admission_slots
WHEN NEW.receiver_id IS NOT NULL AND NEW.receiver_id IS NOT OLD.receiver_id
BEGIN
  UPDATE pair_invitation_slots
  SET digest = NULL
  WHERE digest = NEW.invitation_digest AND expires_at > unixepoch('subsec') * 1000;

  SELECT CASE
    WHEN (NEW.invitation_digest IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM pair_invitation_policy WHERE singleton = 1 AND required = 0
    )) AND CHANGES() <> 1
    THEN RAISE(ABORT, 'qr_pair_invitation_unavailable')
  END;

  UPDATE pair_admission_slots
  SET invited_generation = CASE WHEN NEW.invitation_digest IS NOT NULL THEN NEW.generation END,
      invitation_digest = NULL
  WHERE id = NEW.id;
END;

-- When required, older writers cannot insert a newly established link without
-- an invitation-backed reservation. Do not change existing established links.
CREATE TRIGGER pair_invitation_require_on_pair_insert
AFTER INSERT ON pairings
WHEN NOT EXISTS (SELECT 1 FROM pair_invitation_policy WHERE singleton = 1 AND required = 0)
 AND NOT EXISTS (
   SELECT 1 FROM pair_admission_slots s
   WHERE s.code = NEW.id AND s.receiver_id = NEW.web_receiver_id
     AND s.mobile_id = NEW.mobile_receiver_id AND s.invited_generation = s.generation
     AND s.web_confirmed = 1 AND s.mobile_confirmed = 1
 )
BEGIN
  SELECT RAISE(ABORT, 'qr_pair_invitation_unavailable');
END;
