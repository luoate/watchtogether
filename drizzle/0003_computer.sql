ALTER TABLE users ADD COLUMN public_key TEXT;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN public_key_id TEXT;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN computer_seen_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE rooms ADD COLUMN computer_key TEXT;
--> statement-breakpoint
ALTER TABLE rooms ADD COLUMN computer_key_id TEXT;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS rooms_computer_key ON rooms(computer_key_id);
