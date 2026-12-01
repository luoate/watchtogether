CREATE TABLE watch_invitations (
  invite_hash TEXT PRIMARY KEY,
  room_id TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owner_hash TEXT NOT NULL,
  seed TEXT NOT NULL,
  wrapped_key TEXT,
  key_id TEXT,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER
);
--> statement-breakpoint
CREATE INDEX watch_invitations_expiry ON watch_invitations(expires_at);
--> statement-breakpoint
ALTER TABLE users ADD COLUMN solo_seen_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE solo_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  request TEXT NOT NULL,
  reply TEXT,
  claimed_at INTEGER,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX solo_requests_pending ON solo_requests(key_id, claimed_at, expires_at);
--> statement-breakpoint
CREATE INDEX solo_requests_owner ON solo_requests(user_id, expires_at);
