CREATE TABLE IF NOT EXISTS pair_admission_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch > 0)
);

INSERT OR IGNORE INTO pair_admission_state (singleton) VALUES (1);

CREATE TABLE IF NOT EXISTS pair_admission_slots (
  id INTEGER PRIMARY KEY,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  code TEXT UNIQUE,
  receiver_id TEXT UNIQUE,
  token_hash TEXT,
  phrase TEXT,
  label TEXT,
  expires_at INTEGER,
  mobile_id TEXT,
  mobile_hash TEXT,
  mobile_label TEXT,
  mobile_existing INTEGER NOT NULL DEFAULT 0 CHECK (mobile_existing IN (0, 1)),
  web_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (web_confirmed IN (0, 1)),
  mobile_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (mobile_confirmed IN (0, 1)),
  confirm_retry_at INTEGER NOT NULL DEFAULT 0 CHECK (confirm_retry_at >= 0),
  CHECK (
    (mobile_id IS NULL AND mobile_hash IS NULL AND mobile_label IS NULL)
    OR (code IS NOT NULL AND mobile_id IS NOT NULL AND mobile_hash IS NOT NULL AND mobile_label IS NOT NULL)
  ),
  CHECK (
    (code IS NULL AND receiver_id IS NULL AND token_hash IS NULL AND phrase IS NULL AND label IS NULL AND expires_at IS NULL)
    OR
    (code IS NOT NULL AND receiver_id IS NOT NULL AND token_hash IS NOT NULL AND phrase IS NOT NULL AND label IS NOT NULL AND expires_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_pair_admission_slots_occupied_expiry
  ON pair_admission_slots (expires_at)
  WHERE code IS NOT NULL AND (web_confirmed = 0 OR mobile_confirmed = 0);

CREATE TABLE IF NOT EXISTS pair_admission_room_initializations (
  code TEXT PRIMARY KEY REFERENCES pairings (id),
  slot_id INTEGER NOT NULL REFERENCES pair_admission_slots (id),
  generation INTEGER NOT NULL,
  web_id TEXT NOT NULL REFERENCES receivers (id),
  mobile_id TEXT NOT NULL REFERENCES receivers (id),
  revocation_requested INTEGER NOT NULL DEFAULT 0 CHECK (revocation_requested IN (0, 1)),
  last_reconcile_at INTEGER,
  UNIQUE (slot_id, generation)
);

-- Preallocated separately from pairing slots so completed pairs can release
-- their slot immediately while their proof remains consumed until expiry.
CREATE TABLE IF NOT EXISTS pair_admission_proofs (
  id INTEGER PRIMARY KEY,
  digest TEXT UNIQUE,
  expires_at INTEGER NOT NULL DEFAULT 0,
  CHECK ((digest IS NULL AND expires_at = 0) OR (digest IS NOT NULL AND expires_at > 0))
);

CREATE INDEX IF NOT EXISTS idx_pair_admission_proofs_expiry ON pair_admission_proofs (expires_at);
