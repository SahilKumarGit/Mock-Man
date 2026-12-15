# MockMan

Run local mocks of third-party platforms from one browser dashboard. Use them when you need to build against a platform before you have its sandbox. Each mock behaves like the real API, on its own port. You can also share a mock through Cloudflare, so a product running in the cloud can call it.

The first mock is **Oracle OHIP**, which covers OPERA Cloud REST, OAuth and the Streaming API. It is documented in [mocks/ohip/README.md](mocks/ohip/README.md).

## Run

Requires Node 20 or later.

```bash
./mockman.sh                  # install, build, start, open http://localhost:4000
MOCKMAN_PORT=4100 ./mockman.sh
```

Or install it as a command straight from Git: `npm i -g <git-url>`, then run `mockman`.

The dashboard shows one card per mock:

- **Start / Stop / Restart.** A mock is built the first time it starts. Status and errors (for example, a port already in use) appear on the card.
- **Open UI** opens the mock's own screen. For OHIP, that is where you manage reservations and events and set chaos.
- **Connection** shows the base URL, stream URL and credentials to configure in your product, with copy buttons.
- **Settings** sets the port and the mock's options. Saving restarts the mock.
- **Logs** shows the mock's recent output.
- **Reset data** deletes the mock's saved data, so it starts again from fresh seed data.

Ctrl+C stops MockMan and every mock it started.

## Share via Cloudflare

Turn on **Share via Cloudflare** on a card to get a public `https://…trycloudflare.com` URL. Point your cloud product at it. REST and WebSocket streams both work through it.

- No Cloudflare account is needed. MockMan uses `cloudflared` if it is installed; otherwise it downloads it into `data/bin/` (macOS and Linux).
- Only the mock's real API paths are public, as listed under `share.paths` in its `mock.json`. The mock's UI and its control API stay local.
- While a mock is shared, it requires credentials. Its secrets (for OHIP: the app key, client secret and password) are generated once and kept in `data/mockman.json`, so they stay the same across restarts. The **Connection** dialog shows them, along with the public URLs.
- A quick tunnel's URL changes every time the mock restarts. A fixed hostname needs a named Cloudflare tunnel, which is not built yet.

## Where things live

| Path | Contents |
|---|---|
| `mocks/<id>/` | One folder per mock, with its `mock.json` |
| `data/` | Settings (`mockman.json`), each mock's database (`<id>.sqlite`) and the `cloudflared` download. Ignored by Git. |
| `src/host.ts` | Dashboard server and API (listens on 127.0.0.1 only) |
| `src/mocks.ts` | Mock registry, settings and process lifecycle |
| `src/share.ts` | Public-path proxy and Cloudflare tunnel |
| `public/index.html` | Dashboard |

`MOCKMAN_MOCKS` and `MOCKMAN_DATA` override the mocks and data folders. `MOCKMAN_NO_OPEN=1` stops MockMan from opening the browser.

## Add a mock

See [docs/adding-a-mock.md](docs/adding-a-mock.md).

## Test

```bash
npm test                      # MockMan host tests
cd mocks/ohip && npm test     # OHIP mock tests
```
