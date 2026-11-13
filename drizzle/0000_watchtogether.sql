CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  owner_hash TEXT NOT NULL,
  visibility TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_active INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  UNIQUE(room_id, client_id, kind)
);
--> statement-breakpoint
CREATE INDEX sessions_room_seen ON sessions(room_id, last_seen);
--> statement-breakpoint
CREATE TABLE agent_tokens (
  token_hash TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE envelopes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  client_seq INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  server_time INTEGER NOT NULL,
  UNIQUE(room_id, sender_id, client_seq, nonce)
);
--> statement-breakpoint
CREATE INDEX envelopes_room_seq ON envelopes(room_id, seq);
