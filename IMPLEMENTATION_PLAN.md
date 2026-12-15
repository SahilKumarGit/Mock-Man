# MockMan: Implementation Phases

## Goal

A local tool for developers who need to integrate with a third-party platform before they have its sandbox. MockMan runs on the developer's machine and opens in a browser. The first page lists the available mocks as cards. Each mock is a stateful fake of a real platform's API. The first mock is **Oracle OHIP**, taken from the existing `ohip-mock-utility`.

## What we already have (ohip-mock-utility)

- A single Node 20+ / TypeScript process (`src/server.ts`) with a hand-written router and no framework.
- OHIP REST mocks (reservations, profiles, front-desk actions, folios, guest messages) built from Postman example `templates/`.
- OAuth tokens (`/oauth/v1/tokens`) and the OHIP Streaming API (GraphQL `graphql-ws` at `/subscriptions`).
- Chaos controls: drop, duplicate, delay, reorder, disconnect and outage.
- SQLite persistence (`DB_PATH`), configured entirely through env vars (`src/config.ts`).
- A single-file web UI (`public/index.html`) and a control API under `/mock/api/*`. A health endpoint is at `/mock/api/info`.
- Smoke tests (`test/smoke.test.mjs`) and `run-local.sh`, which can open a tunnel.

It already does everything an OHIP sandbox needs. MockMan does not rewrite it. It hosts it.

## Key design decision: each mock runs as its own process on its own port

The MockMan host is a small launcher and dashboard. Each mock is a self-contained folder that the host starts as a child process, with `PORT`, `DB_PATH` and settings passed as env vars.

Why:
- The OHIP mock needs **no code changes**. It already reads `PORT` and `DB_PATH` from env.
- OHIP clients expect root paths (`/oauth/v1/tokens`, `/rsv/v1/...` and `/subscriptions`). With its own port, the developer points their product at `http://localhost:<port>`, exactly as they would at a real host.
- If one mock crashes, the others keep running. Mocks can use different dependencies, or even different languages.

Rejected alternative: mounting every mock under a path prefix (`/ohip/...`) in one process. That would mean refactoring the OHIP router, WebSocket path and UI links, and it breaks the "same paths as the real API" property.

## Proposed layout

```
Mock-Man/
  package.json            # host only (no runtime deps beyond Node if possible)
  src/host.ts             # registry + process manager + dashboard API
  public/index.html       # dashboard: mock cards
  mocks/
    ohip/                 # ohip-mock-utility, copied in unchanged
      mock.json           # manifest (new, the only added file)
      ...
  data/                   # per-mock SQLite files + mockman.json (settings)
  mockman.sh              # install/build/start + open browser
```

`mock.json` (the contract every mock follows):
```json
{
  "id": "ohip",
  "name": "Oracle OHIP",
  "description": "OPERA Cloud REST + Streaming API",
  "build": "npm ci && npm run build",
  "start": "node dist/server.js",
  "defaultPort": 3001,
  "healthPath": "/mock/api/info",
  "uiPath": "/",
  "settings": [
    { "env": "CHAIN_CODE", "label": "Chain code", "default": "OHIPCHAIN" },
    { "env": "HOTEL_ID", "label": "Hotel", "default": "OHIPSB02" },
    { "env": "STRICT_AUTH", "label": "Require credentials", "type": "boolean", "default": "false" }
  ]
}
```

---

## Phase 0: Setup and decisions (½ day)

- `git init` and copy `ohip-mock-utility-main` into `mocks/ohip/` unchanged.
- Confirm Node 20+ as the only prerequisite.
- Settle the open questions below.

**Done when** `cd mocks/ohip && npm ci && npm run build && npm test` passes in its new location.

## Phase 1: Host and mock cards dashboard (1–2 days)

- `src/host.ts`: a plain `node:http` server, in the same style as the OHIP router, on port `4000`.
- Registry: at startup, scan `mocks/*/mock.json` and validate the required fields.
- `GET /api/mocks` returns the list of manifests with status `stopped`.
- `public/index.html`: a page that loads the list and shows one **card per mock** with its name, description, status badge and port. No framework.

**Done when** `npm start` opens `http://localhost:4000` and shows an OHIP card.

## Phase 2: Mock lifecycle (start, stop, status) (2 days)

- `POST /api/mocks/:id/start | stop | restart`.
- Start: run `build` if `dist/` is missing, then spawn `start` with env `PORT`, `DB_PATH=data/<id>.sqlite` and the saved settings.
- Status: `starting`, `running` or `stopped`, or `error` with the last log lines. Health is checked by polling `healthPath`.
- Before starting, check whether the port is already in use, and give a clear error if it is.
- Keep the last N lines of stdout/stderr in memory. Add `GET /api/mocks/:id/logs`.
- On host exit (Ctrl+C), stop every child process.
- Cards get Start/Stop buttons and a live status (poll every 2 s, or use SSE as OHIP's UI already does).

**Done when** OHIP can be started from its card, its smoke tests pass against the spawned instance, and Ctrl+C leaves no orphan process.

## Phase 3: Open and configure a mock (2 days)

- Card actions:
  - **Open**: opens the mock's own UI (`http://localhost:<port><uiPath>`) in a new tab. The existing OHIP UI is reused as-is.
  - **Connection info**: shows the REST base URL, the stream URL, the credentials and the hashed key. These come from the mock's existing `/mock/api/info`, with copy buttons.
  - **Settings**: a form generated from `manifest.settings` plus the port. Saved to `data/mockman.json`. Applying it restarts the mock.
  - **Reset data**: stop the mock, delete `data/<id>.sqlite*` and start it again (same as OHIP's `FRESH=true`).
  - **Logs**: shows the recent output.
- Optional: auto-start on launch, set per mock.

**Done when** a developer can change the chain code and the auth mode from the dashboard, restart OHIP and connect their product using only the info shown on the card.

## Phase 4: Cloudflare access from the cloud (2 days, required in v1)

The product under development runs in the cloud, so it must reach the local mock APIs (REST and the `wss://` stream) over a public Cloudflare URL.

- **One tunnel per running mock**, pointing at that mock's port. The public URL keeps the real API paths (`https://<x>.trycloudflare.com/rsv/v1/...` and `wss://<x>.trycloudflare.com/subscriptions?key=...`). Cloudflare tunnels carry WebSockets, so the stream works.
- Reuse `run-local.sh`'s `cloudflared` logic in the host: use the installed binary, or download it into `.bin/` on macOS or Linux, then read the public URL from the tunnel output.
- Two modes:
  - **Quick tunnel** (the default): no account is needed, but the URL changes on every start, so the cloud product's config must be updated each time.
  - **Named tunnel** (optional): uses a Cloudflare account, a domain and a tunnel token, set once in MockMan settings, which gives a fixed hostname per mock (e.g. `ohip-mock.example.com`). Recommended once the team relies on it, so the cloud config never changes.
- Card actions: **Share via Cloudflare** turns the tunnel on or off. The card shows the public REST and stream URLs with copy buttons, and a tunnel status: connecting, online or error, with the log lines.
- **Security:** a public URL exposes the mock to anyone who has the link. When sharing is on, turn on `STRICT_AUTH=true` and replace the default credentials (`APP_KEY`, `OAUTH_CLIENT_SECRET`, `OAUTH_PASSWORD`) with generated ones. Generate them once and keep them in `data/mockman.json`, so the cloud config stays valid across restarts.
- Stop the tunnel together with its mock and when the host exits.
- Optional: a "test from outside" check that calls the public health URL to confirm the tunnel works end to end.

**Done when** a service running in the cloud can get a token, call OHIP REST and stay subscribed to the stream through the Cloudflare URL shown on the card.

## Phase 5: Local install and one-command run (1 day)

- `mockman.sh` (based on `run-local.sh`): checks Node, installs and builds the host and every mock, starts the host and opens the browser.
- Write a README covering install, run, Cloudflare setup (quick and named), adding a mock and troubleshooting.

**Done when** a fresh machine with Node 20 can run `git clone … && ./mockman.sh` and reach the dashboard.

## Phase 6: Second-mock readiness and tests (1–2 days)

- Add `mocks/_template/`: a minimal mock (a health endpoint, a single JSON route and a manifest) that proves the contract is generic.
- Write `docs/adding-a-mock.md` covering the manifest fields, the env vars the host provides (`PORT`, `DB_PATH`) and the health endpoint requirement.
- Host tests (`node --test`): registry parsing, start/stop/health and port-conflict handling.
- Run OHIP's existing smoke tests through the host.

**Done when** the template mock appears as a second card and starts, stops and resets like OHIP.

## Later (not in scope now)

- Creating a mock from a Postman collection or OpenAPI file: stateless routes generated from the examples, as OHIP's `templates/` already do.
- A desktop wrapper (tray app) instead of a browser plus terminal.
- Sharing mock definitions across a team.

---

## Open questions

1. **Separate ports or path prefix?** Separate ports are recommended (see above). Confirm.
2. **OHIP source:** copy it into `mocks/ohip/`, which is recommended because it is simplest, or keep it as a git submodule or package that is linked from its own repo?
3. **Distribution:** `git clone` plus a script (recommended to start), an npm package (`npx mockman`), or a desktop app?
4. **Can the dashboard add mocks** (uploading a folder or zip), or are mocks only added by dropping a folder into `mocks/`?
5. **Cloudflare mode:** start with quick tunnels (no account, but the URL changes each run), or set up a named tunnel now (account and domain, with a fixed URL)?

## Estimate

About 10–12 working days for Phases 0–6. OHIP functionality is complete from day one because it is reused unchanged.
