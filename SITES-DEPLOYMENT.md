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
viewer or takes a viewer seat. Anonymous room creation returns 401; web joins
require `sessionToken` in the join body.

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
reopen the room without the fragment; the “电脑端链接” action hands the same key
to the PC.

D1 migrations `0001_accounts.sql` (`users`, `account_tokens`, room
`owner_user_id`, session account columns) and `0002_room_mode.sql`
(`rooms.mode`) are applied with the rest of `drizzle/` on publication. Existing
rows default to `shared`.

## Transport and retention

The Sites build polls once per second while connected, with retries backing off
to ten seconds. Messages retain their encrypted envelope format and are ordered
by server sequence. Retries with the same sender/sequence/nonce are deduplicated.
Web sessions and extension agents use random bearer credentials stored only on
the client; D1 stores credential hashes. Room encryption keys never reach the API.
Private and solo room names are not stored. Public room keys remain intentionally derived
from their room IDs, as in the original implementation.

Presence expires after 90 seconds without a heartbeat; heartbeats write at most
once every 20 seconds per session. Rooms expire after ten minutes without activity.
Each room retains its latest 500 encrypted envelopes. Expired rooms are removed
in bounded batches when another room is created; deletion cascades to sessions,
agent grants and envelopes. Agent pairing grants last 24 hours, after which an
extension that needs to reconnect must be paired again from the room page.

## Extension

Reload `apps/extension` from Chrome's extension manager after updating. Pair the
extension again from the hosted room page. The extension supports the old local
WebSocket transport and the new HTTPS polling transport. Hosted origins must be
explicitly listed in both its manifest and `background.js`; never add arbitrary
origins or pass a room key to a different API host.

The Site retains its existing owner-only audience. Room visibility does not grant
access to a private Site: another visitor also needs Site access. Hosted browser
sign-in and extension cookie behavior require a real Chrome check. The local
transport tests do not verify X login, video CDN access or actual media playback.
