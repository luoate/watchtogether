# WatchTogether on Sites

The Worker under `worker/index.js` is now the only service. `npm run dev` runs
that same Worker source locally against a SQLite shim, so development and
deployment share one implementation. The Sites build wraps it with D1 and the
embedded React UI; room encryption, queue and resolver messages are unchanged.

## Backup before migration

`backups/watchtogether-before-sites-20261113.tar.gz` contains the project before
adaptation, including hidden configuration, Git metadata and existing build
output. Reinstallable `node_modules` and the backup directory itself are excluded.
SHA-256: `1D289E5521296AF991757AF5EF448ECAD85613E6F708475552AC923BDFF0D3E9`.
Extract into a separate empty directory to restore; do not extract over live work.

## Build and verify

Use Node 22.13 or later. On Windows use `npm.cmd` if PowerShell blocks `npm.ps1`.

```sh
npm ci
npm run sites:check
npm run crypto:check
npm run queue:check
npm run build
npm run dev:sites
```

The local Sites preview is `http://127.0.0.1:8787` and persists SQLite data in
ignored `.sites-local/`. This exercises real SQL and HTTP but is not the hosted
D1 runtime. The Worker build embeds frontend assets so it needs no undeclared
asset binding. D1 is declared as `DB` in `.openai/hosting.json`; Sites applies
the schema-only SQL migrations under `drizzle/` during publication.

For the existing M2 suite against a running Sites preview or a local
`npm run dev:api`, leave `BASE_URL` at its default (`http://127.0.0.1:8787`) and
run `npm run m2:check`. This tests the real Node room agent with mocked X
responses, encrypted messages, shared queue controls and room closure.

`npm run library:check`, `npm run follow-provider:check` and `npm run xapi:check` cover
the account library envelope, follow timeline and search fallback and X queryId lookup without
a server.

## Authorized in-room Bilibili playback on iPhone Safari

For videos you have permission to play on your site, set the Vite build variable
`VITE_BILIBILI_MEDIA_SOURCES` in `apps/web/.env.local` (or the build environment):

```dotenv
VITE_BILIBILI_MEDIA_SOURCES={"bilibili:BV1xx411c7mD":"https://media.example.org/authorized/part-1.mp4","bilibili:BV1xx411c7mD~2":"https://media.example.org/authorized/part-2.mp4"}
```

Use the exact BV ID and part. The first part has no suffix; `~1` is an alias,
not a separate entry. An invalid map is ignored. Use an authorized HTTPS,
progressive H.264/AAC MP4 with `Content-Type: video/mp4`, fast-start metadata,
and HTTP byte-range support (`206 Partial Content`) for reliable seeking. The
browser fetches it directly; it must not require login, cookies or a special
referrer. These URLs are visible in the web bundle and to viewers: don't use
private tokens, signed URLs or passwords. This does not resolve arbitrary
Bilibili links or bypass Bilibili's iframe rules.

Rebuild and deploy the same frontend configuration for all room viewers who
need playback sync. Mapped videos use the existing inline player and room
transport controls; Safari might require a first tap. Unmapped videos keep
the official embed and its existing mobile limitations. Node configuration
and pairing do not change; link entry/metadata lookup keep their existing
resolver behavior.

## Accounts and room modes

Login is username-only, with no passwords. `POST /api/auth/login { username }`
returns `{ user, token }`; `GET /api/auth/me` with `Authorization: Bearer <token>`
reads the account back. Tokens are random and D1 stores only their SHA-256 hash.
Because there is no password, a username identifies an account but does not
authenticate a person: anyone who types the same name lands in the same account.
Treat usernames as labels, not credentials. Room content stays protected by the
key in the URL fragment, which never reaches the Worker.

The preset account `computer` (display name `电脑`, `isComputer: true`) is created
on first login. It is the only account that can pair the Node resolver
(`/agent-token` returns `computer_only` for anyone else), and it never counts as a
viewer or takes a viewer seat. Pair once with `wt-daemon init`: the
daemon stores the computer token locally, publishes an ECDH
P-256 public key, and then serves every room automatically. Anonymous room
creation returns 401; web joins require `sessionToken` in the join body.

`GET /api/me/rooms` lists the rooms an account created or joined that are still
active: room ID, mode, visibility/name, owner flag, live viewer count, agent
status and `lastActive`. The home page polls it every 15 seconds. The computer
account does not use it; it uses `GET /api/computer/rooms` instead.

## Admin entry

`POST /api/auth/admin-login { username, password }` accepts only the hardcoded
`admin` / `admin` pair and returns a token for the reserved computer account
marked `is_admin` in `account_tokens`. Ordinary login refuses the username
`admin`. With that token, `GET/POST /api/admin/users` lists or creates viewer
accounts, `DELETE /api/admin/users/:id` deletes a viewer and its rooms,
sessions and tokens, `GET /api/admin/rooms` lists every active room, and
`DELETE /api/admin/rooms/:id` destroys one. The computer account itself cannot
be deleted. The default credentials are a placeholder: change them before any
public deployment.

## Personal library (favorites, keywords and seen history)

Favorites, Discover keyword buttons and the "seen" history belong to the
account, not to a room. The browser seals each list with a fixed built-in key —
`SHA-256` of `wt-library-fixed-v1|123` in `apps/web/src/library-sync.js` — using
AES-256-GCM (`@noble/ciphers`, AAD `wt-library-v1|<userId>|<kind>`),
gzip-compresses the JSON when that is smaller, and stores `{ v, iv, ct, zip? }`
through `PUT /api/me/library { kind, payload }` with
`Authorization: Bearer <token>`. `kind` is `favorites`, `topics` or `seen`.
`GET /api/me/library` returns
`{ items: { [kind]: { payload, updatedAt } } }`. Records live in `user_library`
keyed by `(user_id, kind)` and cascade when the user is deleted. Each ciphertext
is capped at 700,000 base64url characters and the request body at 1 MiB.

The fixed key is public by design: it keeps D1 rows unreadable at a glance in
dumps, dashboards or casual database inspection, but anyone who can read the
frontend bundle can derive it. It is obfuscation, not confidentiality. The
benefit is that every device reads the same records immediately after login,
with no recovery code to copy. Existing per-browser caches
(`wt:favorites:v1:*`, `wt:topics:v1:*`, `wt:seen:v1:*`) stay as offline copies;
the UI merges them on pull and uploads local-only entries. Records written by
the earlier random-key build cannot be opened and are replaced by the local
copy. The local development API (`npm run dev:api`) implements the same routes
against the same D1 schema, so the UI behaves identically before deployment.

The `seen` list keeps the latest 1,000 tweet/media IDs per account. Viewers also
broadcast `seen:state` in the room — `{ userId, bloom, count }`, where `bloom`
is a base64url 16,384-bit Bloom filter from `packages/shared/src/seen.js`.
`feed:request` and `search:request` carry `userId`, `excludeIds` (up to 2,500),
`excludeFilters` (up to 6 Bloom filters) and a random `shuffleSeed`; the
daemon applies them per account and room so the same viewer is not offered
the same items twice and different viewers keep their own history. The
daemon itself keeps only pagination cursors, not a returned-item history, so
an item that was queued but never played can be offered again after it leaves
the queue.
`SYNC_REQUEST` / `SYNC_STATE` exist in the shared protocol but are not sent yet.

## Computer resolver keys

The resolver publishes one long-lived key with `POST /api/computer/key`
(`{ publicKey }`), readable by anyone through `GET /api/computer/key`. Room owners
wrap the 32-byte room key to it and store only the wrapper with
`PUT /api/rooms/:id/computer-key` (`{ wrappedKey }`), authenticated as the owner.
The wrapper is `{ v, keyId, epk, nonce, ciphertext }`: ephemeral ECDH P-256 →
HKDF-SHA256 (`salt=roomId`, `info=wt-computer-key-v1`) → AES-256-GCM over the room
key, with AAD `wt-computer-key-v1|roomId|keyId`. `keyId` is
`base64url(SHA-256("P-256|x|y")).slice(0,22)`. A wrapper for a different key is
refused with 409 `computer_key_changed`; a missing registration with 409
`computer_key_missing`.

`GET /api/computer/rooms` is the resolver's heartbeat and room list: only rooms
whose `computer_key_id` matches the registered key are returned, together with
the wrapper. The daemon unwraps each key locally, then exchanges its account
for an ordinary per-room agent credential with
`POST /api/rooms/:id/computer-join`. That inserts an `agent_tokens` row directly,
without a page session. The server never sees a plaintext room key.

Computer recommendation settings are account-level and stored in D1, so every
endpoint paired to the same computer account reads the same values.
`GET /api/computer/settings` returns `{ settings }` and
`PUT /api/computer/settings` replaces it, both computer-only; the body is
normalized by `packages/shared/src/agent-settings.js` (topics cleaned,
de-duplicated case-insensitively, capped at 30 × 40 characters; three booleans)
and limited to 16 KiB. The daemon controller also receives `settings` from
its four-second `GET /api/computer/rooms` poll and caches the normalized object
in its local state file for room agents. The local copy is only a cache; no
endpoint owns settings.

Migration `0003_computer.sql` adds `users.public_key`, `users.public_key_id`,
`users.computer_seen_at`, `rooms.computer_key` and `rooms.computer_key_id`.
Values are written only by the routes above; publish the migration before
pairing a new resolver. Migration `0007_computer_settings.sql` adds
`users.computer_settings` for the settings object; apply it before publishing a
Worker that reads that column.

Apply `drizzle/0008_solo_viewing.sql` with the updated Worker. It adds pending
invitations, short-lived encrypted resolver requests, and the computer's solo
capability heartbeat. Update the daemon to
enable computer-assisted search while watching alone.

Viewers start with a device-local queue. Opening an invitation displays the
confirmation page. The first guest account to accept creates the private
shared room with the encrypted queue and playback snapshot. Pending invitations
expire after 24 hours. Existing server rooms retain their three modes.

- `solo` — one owner account plus the computer resolver. Not listed publicly,
  capacity is one viewer, other accounts get 403 `room_private` even with the room
  ID and key. Meant for one person watching while the PC provides the queue.
- `shared` — invite-link room for up to three viewers.
- `public` — listed in `GET /api/rooms/public`, key derived from the room ID.

`POST /api/rooms` accepts `{ mode, name? }`. Legacy callers that omit the mode get a `solo` room. The
`mode` and `ownerUserId` are returned by `GET /api/rooms/:id` and include
`room:snapshot` in the polling transport. PATCH/DELETE accept either the legacy
`X-Owner-Token` or the owner account's Bearer token; a different account is
refused even when it can join the room. The viewer retains a private room key
in session storage after opening the link. The paired computer receives its own
wrapped copy.

D1 migrations under `drizzle/` are applied on publication: `0001_accounts.sql`
(`users`, `account_tokens`, room `owner_user_id`, session account columns),
`0002_room_mode.sql` (`rooms.mode`), `0003_computer.sql`, `0004_admin_sessions.sql`
(admin flag on account tokens), `0005_library.sql` (`user_library`),
`0006_room_signals.sql` (`room_signals`) and `0007_computer_settings.sql`
(`users.computer_settings`). Existing rows default to `shared` and to empty
computer settings, which the daemon normalizes to the built-in defaults.

## Transport and retention

The Sites build polls once per second while connected, with retries backing off
to ten seconds. Messages retain their encrypted envelope format and are ordered
by server sequence. Retries with the same sender/sequence/nonce are deduplicated.
Web sessions and Node room agents use random bearer credentials stored only on
the client; D1 stores credential hashes. Plaintext room keys never reach the API;
the server stores and relays only keys wrapped to the computer's public key.
Private and solo room names are not stored. Public room keys remain intentionally derived
from their room IDs, as in the original implementation.

Presence expires after 90 seconds without a heartbeat; polls refresh the session
lease at most once every 20 seconds, and `POST /api/rooms/:id/activity` refreshes
the room's `last_active` while a viewer is playing. Rooms expire after **30
minutes** without activity (join, leave, message, activity or the last viewer
disconnecting). Each room retains its latest 500 encrypted envelopes. Expired
rooms are pruned in batches of 50 at most once a minute on any API request;
deletion cascades to sessions, agent grants and envelopes. The computer account
counts as online while its key registration heartbeat is under 60 seconds old.
Agent pairing grants last 24 hours; the global computer controller simply asks
`computer-join` for a fresh grant when it reconnects or when a room rejects an
expired token with 401, so a paired daemon does not need to be paired again.

## Ephemeral encrypted signals (stage 2)

Apply `drizzle/0006_room_signals.sql` and `drizzle/0007_computer_settings.sql`
before publishing the updated Worker.
It adds a three-slot `room_signals` table bound to the web session's token hash
with cascading deletion and a takeover cleanup trigger. This is separate from
`envelopes`; it never allocates history sequence numbers or updates room activity
or session heartbeats.

The Worker accepts the existing opaque envelope fields
`{ v: 1, roomId, senderId, clientSeq, nonce, ciphertext }` extended with
`{ channel: 'signal', slot: 'status' | 'request' | 'response', sessionId }`.
`senderId` and the nonempty `sessionId` must exactly match the authenticated,
currently joined web session (the page's joined session ID, not its bearer token
or token hash). Agents cannot publish signals. Status/request ciphertext is
limited to 16,384 base64url characters; response uses the existing envelope cap.
Unknown fields are never relayed. No plaintext playback state is accepted or
interpreted by the server.

- The Worker accepts `POST /api/rooms/:id/signals` with the room web-session
  Bearer credential and returns `{ ok: true }`; errors use the normal HTTP
  `{ error }` response (`429 signal_rate_limited` for a newer update within
  250 ms). Join/poll snapshots add `signalSupported: true` and `signals`
  independently of the history cursor.

Each accepted signal is server-stamped with `serverTime` and
`expiresAt = serverTime + 10000`. Only the latest update per authenticated
session and slot is kept. Slots have independent 250 ms minimum write intervals.
An equal/older `clientSeq` is acknowledged but ignored, without TTL refresh;
sequence watermarks survive payload expiry until the session ends, so replay
cannot revive an expired signal. Reads exclude expired signals and inactive
sessions. Takeover and leave remove the session's signals, and room/session
removal cascades; Worker maintenance clears expired ciphertext and expired-session
rows. History endpoints reject `channel: 'signal'` instead of silently inserting
it into durable room history. Signals do not keep an otherwise idle room alive.

Run `npm run sites:check` for actual Worker HTTP/SQL authorization, spoofing,
slot limits, rate/sequence/TTL and lifecycle tests. Run `npm run signals:check`
for the signal-specific integration check; it starts the Worker in-process
against an in-memory D1 shim and shuts everything down in `finally`.

## Node computer resolver

Run `wt-daemon init` once on the resolver computer with the hosted Site URL and
computer account, then run `wt-daemon start`. For the portable Windows build,
use `wt-daemon.cmd`. An already paired Node daemon can be upgraded without
reinitializing; preserve its data directory. Site sign-in and browser fallback
still use dedicated Chrome or Edge sessions when needed. The Worker never
contacts x.com.

The Site retains its existing access controls: a room link does not grant
access to a private Site. Local transport tests do not verify hosted sign-in,
real media-site sessions, CDN access, or playback.
