# Adding a mock

A mock is a folder in `mocks/` that contains a `mock.json`. MockMan finds it at startup and shows it as a card. MockMan itself needs no code change and no new release.

1. Copy `mocks/_template` to `mocks/<id>`. The folder name becomes the mock's id. Folders whose names start with `_` are not listed.
2. Write the mock's server in any language. It has to:
   - listen on the port given in `PORT`;
   - answer `200` on its health path once it is ready;
   - exit when it receives `SIGTERM`.
   It can store data at `DB_PATH`. **Reset data** deletes `DB_PATH` and its `-wal` and `-shm` files.
3. Edit `mock.json` and restart MockMan.

## mock.json

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Card title |
| `description` | | Card text |
| `start` | yes | Command as an array, e.g. `["node", "dist/server.js"]`. It runs in the mock's folder. `node` means the same Node that runs MockMan. |
| `defaultPort` | yes | Port used until it is changed in Settings. Give each mock a different one. |
| `healthPath` | yes | Path that returns `200` when the mock is ready (polled for up to 60 s after start) |
| `build`, `output` | together | Shell command that builds the mock, and a file it produces. The build runs only while `output` is missing. |
| `infoPath` | | Path that returns JSON connection details, shown in the **Connection** dialog. It is called with `X-Forwarded-Host` (and `X-Forwarded-Proto: https` for the public view), so URLs can be built from those headers. |
| `uiPath` | | Path of the mock's own web UI, opened by **Open UI** |
| `settings` | | `[{ "env", "label", "default", "type"?: "boolean" }]`: options shown in **Settings** and passed to the mock as env vars. Only saved values are passed; `default` should match the mock's own default. |
| `share.paths` | | Path prefixes that are public through Cloudflare. Without `share`, the mock cannot be shared. A prefix ending in `/` matches everything under it; any other value matches that exact path and its subpaths. |
| `share.env` | | Env vars forced while shared, e.g. `{ "STRICT_AUTH": "true" }` |
| `share.secrets` | | Env var names that get a random value, generated once, while shared |

The OHIP manifest, [mocks/ohip/mock.json](../mocks/ohip/mock.json), is a complete example.

Keep the mock's UI and control endpoints out of `share.paths`. Anything listed there can be reached by anyone who has the public URL.
