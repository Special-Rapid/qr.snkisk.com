CREATE TABLE web_socket_leases (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  receiver_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  retire_at INTEGER NOT NULL
);

CREATE INDEX web_socket_leases_code ON web_socket_leases(code);
CREATE INDEX web_socket_leases_receiver ON web_socket_leases(receiver_id);
CREATE INDEX web_socket_leases_source ON web_socket_leases(source_key);
CREATE INDEX web_socket_leases_retire ON web_socket_leases(retire_at, id);
