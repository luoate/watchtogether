# WatchTogether on Sites

The original Node/Socket.IO service remains under `apps/server`. `npm run dev`
still runs that local development mode. The Sites build uses a Worker and D1
instead, with the same React UI, room encryption, queue and resolver messages.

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

For the existing M2 suite against a running Sites preview, set `SITES_MODE=1`,
`BASE_URL=http://127.0.0.1:8787`, and `AGENT_URL=http://127.0.0.1:8787/api`, then
run `npm run m2:check`. This tests the actual extension resolver with mocked X
responses, encrypted messages, shared queue controls and room closure.

`npm run build:web` produces the original frontend for the Node service.

## Accounts and room modes

Login is username-only, with no passwords. `POST /api/auth/login { username }`
returns `{ user, token }`; `GET /api/auth/me` with `Authorization: Bearer <token>`
reads the account back. Tokens are random and D1 stores only their SHA-256 hash.
Because there is no password, a username identifies an account but does not
authenticate a person: anyone who types the same name lands in the same account.
Treat usernames as labels, not credentials. Room content stays protected by the
key in the URL fragment, which never reaches the Worker.

The preset account `computer` (display name `电脑`, `isComputer: true`) is created
on first login. It is the only account that can pair the extension
(`/agent-token` returns `computer_only` for anyone else), and it never counts as a
viewer or takes a viewer seat. Pairing happens once on the account home: the
extension stores the computer token in `chrome.storage.local`, publishes an ECDH
P-256 public key, and then serves every room automatically. Anonymous room
creation returns 401; web joins require `sessionToken` in the join body.

## Personal library (favorites and keywords)

Favorites and Discover keyword buttons belong to the account, not to a room.
The browser seals each list with a fixed built-in key — `SHA-256` of
`wt-library-fixed-v1|123` in `apps/web/src/library-sync.js` — using AES-256-GCM
(`@noble/ciphers`, AAD `wt-library-v1|<userId>|<kind>`), gzip-compresses the
JSON when that is smaller, and stores `{ v, iv, ct, zip? }` through
`PUT /api/me/library { kind, payload }` with `Authorization: Bearer <token>`.
`kind` is `favorites` or `topics`. `GET /api/me/library` returns
`{ items: { [kind]: { payload, updatedAt } } }`. Records live in `user_library`
keyed by `(user_id, kind)` and cascade when the user is deleted. Each ciphertext
is capped at 700,000 base64url characters and the request body at 1 MiB.

The fixed key is public by design: it keeps D1 rows unreadable at a glance in
dumps, dashboards or casual database inspection, but anyone who can read the
frontend bundle can derive it. It is obfuscation, not confidentiality. The
benefit is that every device reads the same records immediately after login,
with no recovery code to copy. Existing per-browser caches
(`wt:favorites:v1:*`, `wt:topics:v1:*`) stay as offline copies; the UI merges
them on pull and uploads local-only entries. Records written by the earlier
random-key build cannot be opened and are replaced by the local copy. The Node
development server implements the same routes with an in-memory map, so the UI
behaves identically before deployment.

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
the wrapper. The extension unwraps each key locally, then exchanges its account
for an ordinary per-room agent credential with
`POST /api/rooms/:id/computer-join`. That inserts an `agent_tokens` row directly,
without a page session. The server never sees a plaintext room key.

Migration `0003_computer.sql` adds `users.public_key`, `users.public_key_id`,
`users.computer_seen_at`, `rooms.computer_key` and `rooms.computer_key_id`.
Values are written only by the routes above; publish the migration before
pairing a new extension.

Rooms have three modes:

- `solo` — one owner account plus the computer resolver. Not listed publicly,
  capacity is one viewer, other accounts get 403 `room_private` even with the room
  ID and key. Meant for one person watching while the PC provides the queue.
- `shared` — default; invite-link room, up to three viewers, not listed.
- `public` — listed in `GET /api/rooms/public`, key derived from the room ID.

`POST /api/rooms` accepts `{ mode, name? }`; `mode` defaults to `shared`. The
`mode` and `ownerUserId` are returned by `GET /api/rooms/:id` and include
`room:snapshot` in the polling transport. PATCH/DELETE accept either the legacy
`X-Owner-Token` or the owner account's Bearer token; a different account is
refused even when it can join the room. Solo room keys are also kept in the
browser's `localStorage` (`wt:solo-key:<roomId>`) so the creating device can
reopen the room without the fragment; the resolver picks the room up through its
key list, so no page needs to be opened on the PC.

D1 migrations under `drizzle/` are applied on publication: `0001_accounts.sql`
(`users`, `account_tokens`, room `owner_user_id`, session account columns),
`0002_room_mode.sql` (`rooms.mode`), `0003_computer.sql`, `0004_admin_sessions.sql`
(admin flag on account tokens) and `0005_library.sql` (`user_library`). Existing
rows default to `shared`.

## Transport and retention

The Sites build polls once per second while connected, with retries backing off
to ten seconds. Messages retain their encrypted envelope format and are ordered
by server sequence. Retries with the same sender/sequence/nonce are deduplicated.
Web sessions and extension agents use random bearer credentials stored only on
the client; D1 stores credential hashes. Plaintext room keys never reach the API;
the server stores and relays only keys wrapped to the computer's public key.
Private and solo room names are not stored. Public room keys remain intentionally derived
from their room IDs, as in the original implementation.

Presence expires after 90 seconds without a heartbeat; heartbeats write at most
once every 20 seconds per session. Rooms expire after ten minutes without activity.
Each room retains its latest 500 encrypted envelopes. Expired rooms are removed
in bounded batches when another room is created; deletion cascades to sessions,
agent grants and envelopes. Agent pairing grants last 24 hours; the global
computer controller simply asks `computer-join` for a fresh grant when it
reconnects, so a paired extension does not need to be paired again.

## Extension

Reload `apps/extension` from Chrome's extension manager after updating. Sign in
with the `电脑` account on the hosted home page and pair the extension once; it
stays online and serves every room the account can see. Re-pairing is only needed
after moving to a different Site origin or clearing extension storage. The
extension supports the old local WebSocket transport and the new HTTPS polling
transport. Hosted origins must be explicitly listed in both its manifest and
`background.js`; never add arbitrary origins or pass a room key to a different
API host.

The Site retains its existing owner-only audience. Room visibility does not grant
access to a private Site: another visitor also needs Site access. Hosted browser
sign-in and extension cookie behavior require a real Chrome check. The local
transport tests do not verify X login, video CDN access or actual media playback.
