CREATE TABLE pair_storage_budgets (
  resource TEXT PRIMARY KEY CHECK (resource IN ('pairings', 'receivers')),
  retained INTEGER NOT NULL CHECK (retained >= 0),
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  enforced INTEGER NOT NULL DEFAULT 0 CHECK (enforced IN (0, 1))
);

-- Include active and revoked data. Do not rewrite existing links or tokens.
INSERT INTO pair_storage_budgets (resource, retained, capacity)
SELECT 'pairings', COUNT(*), 2048 FROM pairings;

INSERT INTO pair_storage_budgets (resource, retained, capacity)
SELECT 'receivers', COUNT(*), 4096 FROM receivers;

-- An AFTER trigger runs only for a real insertion, including OR IGNORE callers.
-- ABORT rolls back the statement, and D1 rolls back the containing batch.
CREATE TRIGGER pair_storage_record_pairing
AFTER INSERT ON pairings
BEGIN
  UPDATE pair_storage_budgets
  SET retained = retained + 1
  WHERE resource = 'pairings' AND (enforced = 0 OR retained < capacity);
  SELECT CASE WHEN CHANGES() <> 1 THEN RAISE(ABORT, 'qr_pair_storage_capacity') END;
END;

CREATE TRIGGER pair_storage_record_receiver
AFTER INSERT ON receivers
BEGIN
  UPDATE pair_storage_budgets
  SET retained = retained + 1
  WHERE resource = 'receivers' AND (enforced = 0 OR retained < capacity);
  SELECT CASE WHEN CHANGES() <> 1 THEN RAISE(ABORT, 'qr_pair_storage_capacity') END;
END;

CREATE TRIGGER pair_storage_remove_pairing
AFTER DELETE ON pairings
BEGIN
  UPDATE pair_storage_budgets SET retained = retained - 1 WHERE resource = 'pairings';
END;

CREATE TRIGGER pair_storage_remove_receiver
AFTER DELETE ON receivers
BEGIN
  UPDATE pair_storage_budgets SET retained = retained - 1 WHERE resource = 'receivers';
END;
