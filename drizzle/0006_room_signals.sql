CREATE TABLE room_signals (
  token_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE ON UPDATE CASCADE,
  slot TEXT NOT NULL CHECK(slot IN ('status', 'request', 'response')),
  client_seq INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  server_time INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(token_hash, slot)
);
--> statement-breakpoint
CREATE INDEX room_signals_expiry ON room_signals(expires_at);
--> statement-breakpoint
CREATE TRIGGER room_signals_takeover BEFORE UPDATE OF token_hash ON sessions
WHEN OLD.token_hash <> NEW.token_hash
BEGIN
  DELETE FROM room_signals WHERE token_hash = OLD.token_hash;
END;
