# WatchTogether on Sites

The original Node/Socket.IO service remains under `apps/server`. `npm run dev`
still runs that local development mode. The Sites build uses a Worker and D1
instead, with the same React UI, room encryption, queue and resolver messages.

## Original Node version

The `node-classic` GitHub branch preserves the original pre-migration source.
Local backup archives are intentionally not committed.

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

## Transport and retention

The Sites build polls once per second while connected, with retries backing off
to ten seconds. Messages retain their encrypted envelope format and are ordered
by server sequence. Retries with the same sender/sequence/nonce are deduplicated.
Web sessions and extension agents use random bearer credentials stored only on
the client; D1 stores credential hashes. Room encryption keys never reach the API.
Private room names are not stored. Public room keys remain intentionally derived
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

The current Site is public and requires no ChatGPT login. Room privacy and Site
visibility are separate: private rooms still require their encryption keys.
Extension behavior requires a real Chrome check. The local
transport tests do not verify X login, video CDN access or actual media playback.
