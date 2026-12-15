# OHIP Mock Utility

A test double for Oracle Hospitality Integration Platform (OHIP) / OPERA Cloud. It is one Node process that provides:

- **Stateful REST mocks** for the APIs in the `GenerateOHIPPaths` collection, plus the write APIs needed to drive state: reservations, profiles, check-in and check-out and their reversals, and guest messages.
- **The OHIP Streaming API**: a GraphQL `newEvent` subscription over `graphql-ws` at `/subscriptions?key=SHA256(appKey)`. It supports offset replay, `delta` mode, `offsetType: "highest"`, hotel filtering and Oracle's close codes.
- **A web UI** at `/` for creating, updating and cancelling reservations and profiles, running the front-desk actions, editing guest messages, browsing every event sent and playing any of them again (one, a selection, or a filtered set, with an interval), firing hand-made events, and turning on chaos (drop, duplicate, delay, reorder, pause, disconnect, outage).

State is held in memory while running and written through to **SQLite** (`./data/ohip-mock.sqlite` by default), so reservations, profiles, guest messages, the event log with its offsets, consumer positions, id sequences, the business date and chaos settings all survive a restart. `DB_PATH=off` keeps everything in memory only; **Reset data** in the UI clears the database too.

## Run

```bash
npm install
npm run build
npm start                    # http://localhost:3000
# or: PORT=4000 SEED_COUNT=200 CHAIN_CODE=MYCHAIN APP_KEY=my-key npm start
npm test                     # smoke tests: REST + real graphql-ws client
```

Requires Node 20 or later. The runtime dependencies are `graphql`, `graphql-ws`, `ws` and `better-sqlite3` (prebuilt binaries for macOS, Linux and Windows).

## Run locally with a public URL

```bash
./run-local.sh                     # installs, builds, starts, and opens a free Cloudflare quick tunnel
TUNNEL=ngrok ./run-local.sh        # use ngrok instead (run `ngrok config add-authtoken <token>` once)
TUNNEL=none ./run-local.sh         # local only
STRICT_AUTH=true APP_KEY=my-secret SEED_COUNT=100 ./run-local.sh
FRESH=true ./run-local.sh          # delete the SQLite file and start from fresh seed data
```

The script prints the local and public UI, REST and `wss://` streaming URLs, with the hashed key filled in. Ctrl+C stops both the server and the tunnel. If `cloudflared` isn't installed, the script downloads it into `.bin/` (on macOS and Linux). Cloudflare quick tunnels need no account and support WebSockets, but the URL changes on every run.

## Credentials

The mock checks the same credentials as OHIP whenever **Require credentials** is on (`STRICT_AUTH=true`, or the toggle in the UI's Stream & chaos tab). When it's off, any token is accepted.

| Credential | Default | Env var | Used for |
|---|---|---|---|
| Client id | `mock-client-id` | `OAUTH_CLIENT_ID` | Basic auth username on `/oauth/v1/tokens` |
| Client secret | `mock-client-secret` | `OAUTH_CLIENT_SECRET` | Basic auth password |
| Username | `mock-user` | `OAUTH_USERNAME` | `grant_type=password` |
| Password | `mock-password` | `OAUTH_PASSWORD` | `grant_type=password` |
| App key | `mock-app-key` | `APP_KEY` | `x-app-key` header on every call; SHA-256 of it in the stream `?key=` |
| Enterprise id | `MOCKENT` | `ENTERPRISE_ID` | `enterpriseId` header for `grant_type=client_credentials` (OCIM) |

- `POST /oauth/v1/tokens` supports both grants from the collection. A wrong app key or client gives 401 `invalid_client`. A wrong user or password gives 400 `invalid_grant`. A missing enterpriseId gives 400 `invalid_request`.
- Tokens are signed JWTs (`{access_token, expires_in, token_type: "Bearer"}`). They expire after `TOKEN_TTL_SECONDS` (default 3600, also editable in the UI), so you can test token refresh with a short lifetime. They survive restarts.
- REST calls need `Authorization: Bearer <token>` and `x-app-key`. Without them they get 401 in OHIP's error format.
- The stream needs the token in the `connection_init` payload (`Authorization: "Bearer …"`) and the hashed key in the URL. Without them it closes with **4401**.
- **Revoke all tokens** (UI, or `POST /mock/api/auth/revoke`) invalidates every token issued so far and disconnects stream consumers.

The UI shows the credentials. That's fine for a test mock, but share a public URL only with people who should have them.

## Point your product at it

| Setting | Value |
|---|---|
| REST host | `http://localhost:3000` |
| OAuth | `POST /oauth/v1/tokens` (see Credentials) |
| Streaming URL | `ws://localhost:3000/subscriptions?key=<sha256 hex of APP_KEY>` (the UI shows the exact URL) |
| Subprotocol | `graphql-transport-ws` |
| `connection_init` payload | `{ "Authorization": "Bearer <token>" }` (`token` or `access_token` keys are also accepted) |
| Chain code | `CHAIN_CODE`, default `OHIPCHAIN` |
| Hotel | `HOTEL_ID`, default `OHIPSB02` |

```graphql
subscription {
  newEvent(input: { chainCode: "OHIPCHAIN", offset: "1005", delta: false }) {
    metadata { offset uniqueEventId }
    moduleName eventName primaryKey timestamp hotelId publisherId actionInstanceId
    detail { oldValue newValue elementName scopeFrom scopeTo elementType elementRole elementSequence }
  }
}
```

Import `ohip-mock.postman_environment.json` to run the original Postman collection against the mock.

## Streaming behaviour (from Oracle's Streaming Implementation Guide)

| Behaviour | Mock |
|---|---|
| Offset | A string. It increases by 1 per event and starts at `OFFSET_START` (default 1000). |
| `offset: "N"` | Replays from N onward, including N (set `REPLAY_INCLUSIVE=false` to exclude N), then continues live. |
| `offsetType: "highest"` | Sends the latest event, then continues live. `"lowest"` (a mock extension) replays the whole buffer. |
| No offset | Resumes after the last event this consumer (app key + chain) received. A first-ever connection gets live events only. |
| `delta: true` | `detail` only contains elements whose value changed. |
| `hotelCode` | Filters by `hotelId`. |
| Retention | 7 days (`RETENTION_HOURS`), with a buffer cap of `EVENT_BUFFER_SIZE` events. |
| One consumer per app key + chain | A second subscriber is closed with **4409 Too Many Requests**. |
| Wrong chain | **4403 Forbidden** |
| Bad or expired token, or wrong hashed key (when credentials are required) | **4401 Unauthorized - Invalid credentials.** |
| Wrong or missing subprotocol | **4406** |
| No `connection_init` within 5 s | **4408** |
| Outage button | **4504 Service Timeout**. New connections are refused for N seconds. |
| ping/pong | Handled by graphql-ws. |

Chaos settings only affect live delivery. Replaying by offset always returns the clean log, so you can test that your consumer recovers from gaps and duplicates.

### Event catalogue

`moduleName` is `RESERVATION` or `PROFILE`, uppercase, as in Oracle's guest-message example. Set `MODULE_NAME_CASE=title` to get `Reservation` or `Profile` instead. `primaryKey` is the reservation id, or the profile id for profile events.

| Action | eventName | REST route (mock) |
|---|---|---|
| Create reservation | `NEW RESERVATION` (preceded by `NEW PROFILE` when a profile is created) | `POST /rsv/v1/hotels/{h}/reservations` |
| Update reservation | `UPDATE RESERVATION` | `PUT /rsv/v1/hotels/{h}/reservations/{id}` |
| Cancel reservation | `CANCEL` (OPERA's name for it) | `POST /rsv/v1/hotels/{h}/reservations/{id}/cancellations` |
| Advance check-in | `ADVANCE CHECK IN` | `POST /fof/v1/hotels/{h}/reservations/{id}/advanceCheckIns` |
| Reverse advance check-in | `REVERSE ADVANCE CHECK IN` | `DELETE /fof/v1/hotels/{h}/reservations/{id}/advanceCheckIns` |
| Check in | `CHECK IN` | `POST /fof/v1/hotels/{h}/reservations/{id}/checkIns` |
| Reverse check-in | `REVERSE CHECK IN` | `DELETE /fof/v1/hotels/{h}/reservations/{id}/checkIns` |
| Check out | `CHECK OUT` | `POST /csh/v1/hotels/{h}/reservations/{id}/checkOuts` |
| Reverse check-out | `REVERSE CHECK OUT` | `POST /csh/v1/hotels/{h}/reservations/{id}/reverseCheckOuts` ⚠ assumed path |
| New guest message | `NEW GUEST MESSAGE` | `POST /rsv/v1/hotels/{h}/reservations/{id}/guestMessages` |
| Update guest message | `UPDATE GUEST MESSAGE` | `PUT /rsv/v1/hotels/{h}/reservations/{id}/guestMessages/{mid}` |
| Delete guest message | `DELETE GUEST MESSAGE` | `DELETE /rsv/v1/hotels/{h}/reservations/{id}/guestMessages/{mid}` |
| Create profile | `NEW PROFILE` | `POST /crm/v1/profiles` |
| Update profile | `UPDATE PROFILE` | `PUT /crm/v1/profiles/{id}` |
| Delete profile | `DELETE PROFILE` | `DELETE /crm/v1/profiles/{id}` |

To rename an event without code changes, use `EVENT_NAMES='{"CANCEL":"CANCEL RESERVATION"}'`.

Reservation events carry the OPERA data elements `CONFIRMATION NO`, `RESERVATION STATUS` (`RESERVED`, `CHECKED IN`, `CHECKED OUT`, `CANCELLED`), `ARRIVAL DATE`, `DEPARTURE DATE`, `LENGTH OF STAY`, `ROOM`, `ROOM TYPE`, `RATE CODE`, `RATE AMOUNT`, `CURRENCY CODE`, `ADULTS`, `CHILDREN`, `NUMBER OF ROOMS`, `NAME`, `FIRST NAME`, `GUEST NAME ID`, `MARKET CODE`, `SOURCE CODE`, `PAYMENT METHOD`, `SPECIAL REQUEST` and `ADVANCE CHECKED IN YN`. `scopeFrom` and `scopeTo` hold the stay dates.

Guest message events copy Oracle's published sample: `RESERVATION STATUS`, `ROOM`, `DELIVERY STATUS`, `GUEST NAME`, `MESSAGE DATE`, `MESSAGE ID`, `MESSAGE TEXT`, `MESSAGE TYPE` and `USER NAME`.

## Other REST routes (read)

`GET /rsv/v1/hotels/{h}/reservations/{id}`, `GET /rsv/v1/hotels/{h}/reservations?reservationStatuses=…`, `POST /rsv/v1/hotels/{h}/reservations/searches`, `GET /crm/v1/profiles/{id}`, `GET /csh/v1/hotels/{h}/reservations/{id}/folios`, `POST /csh/v1/hotels/{h}/reservations/{id}/charges`, `GET /rsv/v1/hotels/{h}/guestMessages?room=…&reservationId=…`, `PUT /hsk/v1/hotels/{h}/serviceRequests`, `GET /ent/config/v1/languages`.

Every response starts from the matching example in the Postman collection (`templates/`), with the modelled fields overwritten. Errors use OHIP's problem shape (`title`, `status`, `o:errorCode`, `o:errorDetails`). An invalid state transition returns 409, for example checking out a reservation that is not in house.

The search APIs accept `reservationStatuses` (`Reserved`, `DueIn`, `InHouse`, `CheckedIn`, `DueOut`, `CheckedOut`, `Cancelled`), `surname`, `givenName`, `roomId`, `arrivalStartDate`, `arrivalEndDate`, `departureStartDate`, `departureEndDate`, `limit` and `offset`. `OFFSET_MODE=page` (the default) treats `offset` as a 1-based page number. `OFFSET_MODE=item` treats it as a record offset.

## Control API (used by the UI; handy for scripted tests)

| Route | Purpose |
|---|---|
| `POST /mock/api/reservations/bulk` | `{count, intervalMs, arrivalFrom, arrivalTo, departureFrom?, departureTo?, minNights?, maxNights?, roomType?, ratePlanCode?, adults?, profileMode: new\|newSilent\|existing, profileId?, then: ""\|advanceCheckIn\|checkIn}` |
| `POST /mock/api/bulk-action` | `{ids, action, intervalMs, body}`. `action` is any of `checkIn`, `checkOut`, `cancel`, `advanceCheckIn`, `reverseCheckIn`, `reverseCheckOut`, `reverseAdvanceCheckIn`, `newGuestMessage` or `update`. `update` with `body: {random: true}` gives each reservation 2–3 random changes (rate plan, rate amount, adults, children, market, source, payment, special request or departure date), so every one emits `UPDATE RESERVATION` with real changes. `update` with `body: {fields: {<field>: {mode, value?, from?, to?}}}` is the bulk edit behind **Edit selected…**: `mode` is `random`, `value` (roomType, ratePlanCode, marketCode, sourceCode, paymentMethod, specialRequest) or `range` (rateAmount, adults, children, nights, arrivalDate, roomId). A room range assigns distinct free rooms in order and sets the room type from the room. |
| `POST /mock/api/reservations/{id}/{action}` | Runs a single action. `checkIn` accepts `{roomId}`. |
| `POST /mock/api/events/replay` | `{offsets[], intervalMs?, keepUniqueEventId?}` re-sends past events as new events: new offset and timestamp, same content. With `keepUniqueEventId` the original id is kept, like an OHIP redelivery. Data is not changed. |
| `POST /mock/api/events` | Fires a raw event without changing state: `{moduleName, eventName, primaryKey, hotelId?, detail[]}` |
| `PUT /mock/api/chaos` | `{drop:{enabled,rate}, duplicate:{enabled,rate}, delay:{enabled,ms,jitterMs}, reorder:{enabled,window}, paused}` |
| `POST /mock/api/stream/disconnect` | `{code, reason}` |
| `POST /mock/api/stream/outage` | `{seconds}` |
| `POST /mock/api/reset` | `{count, clearEvents}` |
| `PUT /mock/api/business-date` | `{date}` |
| `PUT /mock/api/auth` | `{required, tokenTtlSeconds}` |
| `POST /mock/api/auth/token`, `POST /mock/api/auth/revoke` | Issue a token without credentials; revoke all tokens. |
| `GET /mock/api/state`, `GET /mock/api/events?after=OFFSET` | Inspect state and events. |
| `GET /mock/api/rooms` | Every room with its type and the in-house reservation in it, if any. When a reservation is created or updated with a room number, an existing room is used (the reservation takes its type) and a new number becomes a new room of the chosen type, saved in SQLite. `POST /mock/api/reservations` with `autoRoom: true` uses a free room of the type, or creates the next number when none is free. `POST /mock/api/reservations/bulk` with `roomStart: "1001"` gives reservation *i* room 1001 + *i*. |

## Environment variables

`PORT` (3000), `DB_PATH` (./data/ohip-mock.sqlite, or `off`), `HOTEL_ID` (OHIPSB02), `HOTEL_NAME`, `CHAIN_CODE` (OHIPCHAIN), `APP_KEY` (mock-app-key), `PUBLISHER_ID`, `USER_NAME`, `CURRENCY` (USD), `SEED_COUNT` (25), `BUSINESS_DATE` (today), `OFFSET_START` (1000), `EVENT_BUFFER_SIZE` (100000), `RETENTION_HOURS` (168), `REPLAY_INCLUSIVE` (true), `MODULE_NAME_CASE` (upper), `STRICT_AUTH` (false), `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_USERNAME`, `OAUTH_PASSWORD`, `ENTERPRISE_ID`, `TOKEN_TTL_SECONDS` (3600), `STRICT_HOTEL` (false), `CONNECTION_INIT_TIMEOUT_MS` (5000), `OFFSET_MODE` (page), `EVENT_NAMES` (JSON renames).

## Known assumptions (verify against your OHIP environment)

1. **`connection_init` field names.** Oracle doesn't document them. Several common names are accepted, and the UI shows which keys your client sent.
2. **Reverse check-out REST path.** The path is assumed, not confirmed in Oracle's docs.
3. **Write-API response bodies.** Create returns 201 with `Location` and links. Action endpoints return `{links, warnings}`. The collection has no examples for these.
4. **Full vs delta detail.** In full mode every element is sent, with `oldValue` equal to `newValue` when unchanged, matching Oracle's guest-message sample. Delta mode only sends changes.
5. **Resume without an offset.** Real OHIP keeps a server-side position. The mock emulates it per app key and chain and saves it in SQLite, so it survives restarts.
6. **Render free tier.** Render's free disk is wiped on every redeploy or spin-down, so SQLite only keeps data between restarts when you run locally or on a server with a persistent disk.

Sources: Oracle OHIP Streaming Implementation Guide (subscribe examples, interpreting the event, replaying events, troubleshooting, FAQ), the OHIP guest-message workflow guide and the OPERA Cloud Business Events reservation module.
