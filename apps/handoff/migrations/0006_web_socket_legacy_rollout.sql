CREATE TABLE web_socket_legacy_rollout (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  last_code TEXT NOT NULL DEFAULT '',
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
);

INSERT INTO web_socket_legacy_rollout (singleton) VALUES (1);
