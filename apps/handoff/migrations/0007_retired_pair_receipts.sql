CREATE TABLE retired_pair_receipts (
  code TEXT PRIMARY KEY,
  web_id TEXT NOT NULL,
  mobile_id TEXT NOT NULL,
  web_hash TEXT NOT NULL,
  mobile_hash TEXT NOT NULL,
  revoked_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > revoked_at)
);

CREATE INDEX idx_retired_pair_receipt_expiry ON retired_pair_receipts (expires_at, code);

CREATE INDEX idx_pairings_retired_at
  ON pairings (revoked_at, id) WHERE revoked_at IS NOT NULL;

ALTER TABLE pairings ADD COLUMN collection_retry_at INTEGER NOT NULL DEFAULT 0;
