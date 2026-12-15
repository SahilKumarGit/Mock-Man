# MockMan

Run local mocks of third-party platforms from one browser dashboard. Use them when you need to build against a platform before you have its sandbox. Each mock behaves like the real API, on its own port. You can also share a mock publicly through Tailscale Funnel (ts.net) or Cloudflare, so a product running in the cloud can call it.

The first mock is **Oracle OHIP**, which covers OPERA Cloud REST, OAuth and the Streaming API. It is documented in [mocks/ohip/README.md](mocks/ohip/README.md).

## Install and run

Requires Node 20 or later and git. One line, on macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/SahilKumarGit/Mock-Man/master/mockman.sh | bash
```

This clones MockMan into `~/mockman` (set `MOCKMAN_HOME` to choose another folder) and runs its setup. Run the same line again to update and start it. Answers can be passed to the one-liner too:

```bash
curl -fsSL https://raw.githubusercontent.com/SahilKumarGit/Mock-Man/master/mockman.sh | MOCKMAN_PORT=4100 MOCKMAN_TUNNEL=cloudflare bash
```

From a clone, run the script directly:

```bash
git clone https://github.com/SahilKumarGit/Mock-Man.git && cd Mock-Man && ./mockman.sh
```

The script asks two questions, then installs what is needed, builds and opens the dashboard:

```
Dashboard port [4000]:
Tunnel for sharing mocks with the cloud:
  1) Tailscale Funnel  - fixed https://<machine>.<tailnet>.ts.net URL (needs a free Tailscale account)
  2) Cloudflare        - quick tunnel, random URL on every restart, no account
  3) None              - local only
Choose 1, 2 or 3 [1]:
```

- **Remembered answers.** Your answers are saved in `data/setup.env` and offered as the defaults next time, so pressing Enter twice repeats the last setup.
- **Installs what the tunnel needs.** It asks before installing anything:
  - **Tailscale:** installs it, starts it and signs you in (see [Set up Tailscale Funnel](#set-up-tailscale-funnel-tsnet)).
  - **Cloudflare:** installs `cloudflared` with Homebrew on macOS. Without Homebrew, MockMan downloads it the first time you share.
  - **None:** installs nothing and hides sharing on the cards.
- **No questions:** `MOCKMAN_YES=1 ./mockman.sh` reuses the last answers (or the defaults) and installs without asking. Answers can also be given up front:

```bash
MOCKMAN_PORT=4100 MOCKMAN_TUNNEL=tailscale ./mockman.sh   # tunnel: tailscale, cloudflare or none
MOCKMAN_NO_OPEN=1 ./mockman.sh                            # do not open the browser
```

Or install it as a command: `npm i -g github:SahilKumarGit/Mock-Man`, then run `mockman` (set `MOCKMAN_PORT` and `MOCKMAN_TUNNEL` yourself).

The dashboard shows one card per mock:

- **Start / Stop / Restart.** A mock is built the first time it starts. Status and errors (for example, a port already in use) appear on the card.
- **Open UI** opens the mock's own screen. For OHIP, that is where you manage reservations and events and set chaos.
- **Connection** shows the base URL, stream URL and credentials to configure in your product, with copy buttons.
- **Settings** sets the port and the mock's options. Saving restarts the mock.
- **Logs** shows the mock's recent output.
- **Reset data** deletes the mock's saved data, so it starts again from fresh seed data.

Ctrl+C stops MockMan and every mock it started.

## Share publicly (Tailscale Funnel or Cloudflare)

Turn on **Share publicly via** on a card and pick a provider. MockMan shows the public URL; point your cloud product at it. REST and WebSocket streams both work through either provider.

| Provider | URL | Needs |
|---|---|---|
| **Tailscale Funnel (ts.net)** | `https://<machine>.<tailnet>.ts.net`, the same every time | Tailscale installed and signed in, with Funnel allowed for this machine. If it is not, the card shows the link that turns it on. |
| **Cloudflare quick tunnel** | `https://<random>.trycloudflare.com`, new on every restart | Nothing. MockMan uses `cloudflared` if it is installed; otherwise it downloads it into `data/bin/` (macOS and Linux). Quick tunnels have no uptime guarantee and are rate-limited. |

- The provider is remembered for each mock. Switching it while shared opens the new tunnel without restarting the mock.
- Tailscale Funnel serves only ports 443, 8443 and 10000. MockMan uses the first one that is free, so up to three mocks can be shared at once, e.g. `https://….ts.net` and `https://….ts.net:8443`. Ports held by a `tailscale funnel` you started yourself are skipped.
- Only the mock's real API paths are public, as listed under `share.paths` in its `mock.json`. The mock's UI and its control API stay local. Don't run `tailscale funnel <mock port>` yourself, because that publishes the mock's UI and control API too.
- While a mock is shared, it requires credentials. Its secrets (for OHIP: the app key, client secret and password) are generated once and kept in `data/mockman.json`, so they stay the same across restarts. The **Connection & credentials** dialog shows them, along with the public URLs.

### Set up Tailscale Funnel (ts.net)

Funnel publishes a local service at `https://<machine>.<tailnet>.ts.net` through Tailscale's network. The URL never changes, so your cloud product's settings stay valid. Choosing **1** in `./mockman.sh` does steps 1–3 for you.

1. **Create a free account** at <https://login.tailscale.com/start>.
2. **Install Tailscale.**
   - macOS: `brew install tailscale` then `sudo brew services start tailscale`. The app from <https://tailscale.com/download/mac> also works.
   - Linux: `curl -fsSL https://tailscale.com/install.sh | sh`.
3. **Sign in:** `tailscale up` (Linux: `sudo tailscale up`). Open the link it prints.
4. **Allow HTTPS and Funnel for your tailnet.** This is done once, in the admin console:
   - *DNS* page: turn on **MagicDNS** and **HTTPS Certificates**.
   - *Access controls*: allow Funnel for your machines, for example:
     ```json
     "nodeAttrs": [{ "target": ["autogroup:member"], "attr": ["funnel"] }]
     ```
   If you skip this, the first share shows a link on the card that turns Funnel on for this machine.
5. **Check:** `tailscale status` lists your machine, and `tailscale funnel status` runs without error.

Notes:
- **Public ports.** Funnel offers only ports **443, 8443 and 10000**. MockMan takes the first free one, so the second shared mock gets `https://….ts.net:8443`.
- **Don't publish the mock port yourself.** Running `tailscale funnel 3001` makes the mock's UI and `/mock/api/*` (which shows credentials) public. Share from the card instead.
- **Running state.** Funnel only works while Tailscale is running and this machine is awake.

### Set up Cloudflare quick tunnel

Quick tunnels need no account. Each share gets a random `https://<words>.trycloudflare.com` URL, which changes every time the mock restarts.

1. Install `cloudflared` (optional; choosing **2** in `./mockman.sh` does it).
   - macOS: `brew install cloudflared`.
   - Linux: get the package from <https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/>.
   - Without it, MockMan downloads `cloudflared` into `data/bin/` (macOS and Linux) the first time you share.
2. Turn on **Share publicly via → Cloudflare quick tunnel** on a card and wait for **online** (about 10–60 s).

Notes:
- **No uptime guarantee.** Quick tunnels are for testing. Cloudflare rate-limits them: `429 Too Many Requests` in the logs means wait a while before sharing again, and avoid turning sharing off and on repeatedly.
- **Nearby data center in maintenance.** If the URL never opens and the logs show the tunnel connected, try routing through another region: `TUNNEL_REGION=us ./mockman.sh`.
- **Fixed URL.** For an address that never changes, use Tailscale Funnel, or a named Cloudflare tunnel on your own domain (not built into MockMan yet).

### Troubleshooting

| Card shows | What to do |
|---|---|
| `Tailscale is NeedsLogin` / `Stopped` | Run `tailscale up` (or open the Tailscale app) and sign in |
| `Turn on Funnel for this machine…` with a link | Open the link, allow Funnel, then turn sharing off and on |
| `all are in use` (Funnel ports) | Stop sharing another mock, or stop a `tailscale funnel` you started yourself (`tailscale funnel status` shows them) |
| `No tunnel URL after 60 s` / `Tunnel stopped (exit 1)` (Cloudflare) | See the card's **Logs**; for `429` wait and retry later, or switch to Tailscale |
| `online` but the URL does not open | Wait a minute for DNS; with Cloudflare, check the logs for a closed connection, then retry or switch provider |

## Where things live

| Path | Contents |
|---|---|
| `mocks/<id>/` | One folder per mock, with its `mock.json` |
| `data/` | Your `./mockman.sh` answers (`setup.env`), settings (`mockman.json`), each mock's database (`<id>.sqlite`) and the `cloudflared` download. Ignored by Git. |
| `src/host.ts` | Dashboard server and API (listens on 127.0.0.1 only) |
| `src/mocks.ts` | Mock registry, settings and process lifecycle |
| `src/share.ts` | Public-path proxy, Tailscale Funnel and Cloudflare tunnel |
| `public/index.html` | Dashboard |

`MOCKMAN_MOCKS` and `MOCKMAN_DATA` override the mocks and data folders. `MOCKMAN_NO_OPEN=1` stops MockMan from opening the browser.

## Add a mock

See [docs/adding-a-mock.md](docs/adding-a-mock.md).

## Test

```bash
npm test                      # MockMan host tests
cd mocks/ohip && npm test     # OHIP mock tests
```
