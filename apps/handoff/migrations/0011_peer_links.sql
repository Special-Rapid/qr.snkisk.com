CREATE TABLE peer_links (
 id TEXT PRIMARY KEY NOT NULL,
 first_id TEXT NOT NULL,
 second_id TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 revoked_at INTEGER,
 active_first TEXT GENERATED ALWAYS AS (CASE WHEN revoked_at IS NULL THEN first_id END) VIRTUAL REFERENCES receivers(id),
 active_second TEXT GENERATED ALWAYS AS (CASE WHEN revoked_at IS NULL THEN second_id END) VIRTUAL REFERENCES receivers(id),
 CHECK(first_id <> second_id)
);
CREATE UNIQUE INDEX idx_peer_links_active ON peer_links(first_id,second_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_peer_links_second ON peer_links(second_id,revoked_at);
CREATE INDEX peer_active_first ON peer_links(active_first);
CREATE INDEX peer_active_second ON peer_links(active_second);
CREATE TRIGGER peer_live BEFORE INSERT ON peer_links WHEN NEW.revoked_at IS NULL
BEGIN
 SELECT CASE WHEN (SELECT count(*) FROM receivers WHERE id IN (NEW.first_id,NEW.second_id)
 AND kind IN ('mobile','web') AND revoked_at IS NULL)<>2 THEN RAISE(ABORT,'inactive endpoint') END;
END;
CREATE TRIGGER peer_linked AFTER INSERT ON peer_links WHEN NEW.revoked_at IS NULL
BEGIN
 UPDATE receivers SET unlinked_at=NULL WHERE kind='mobile' AND id IN (NEW.first_id,NEW.second_id);
END;
CREATE TRIGGER peer_retired AFTER UPDATE OF revoked_at ON peer_links WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
 UPDATE receivers SET unlinked_at=max(created_at,NEW.revoked_at,coalesce(unlinked_at,0))
 WHERE id IN (NEW.first_id, NEW.second_id) AND kind='mobile' AND revoked_at IS NULL
 AND NOT EXISTS (SELECT 1 FROM pairings WHERE mobile_receiver_id=receivers.id AND revoked_at IS NULL)
 AND NOT EXISTS (SELECT 1 FROM peer_links WHERE active_first=receivers.id OR active_second=receivers.id);
END;
CREATE TRIGGER peer_keep_linked AFTER UPDATE OF unlinked_at ON receivers
 WHEN NEW.unlinked_at IS NOT NULL AND NEW.kind='mobile' AND EXISTS
 (SELECT 1 FROM peer_links WHERE active_first=NEW.id OR active_second=NEW.id)
BEGIN
 UPDATE receivers SET unlinked_at=NULL WHERE id=NEW.id;
END;
