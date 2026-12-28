# Paperlane

**Live demo:** [https://paperlane-review.fly.dev](https://paperlane-review.fly.dev)

Paperlane reviews the invoices and contracts in a Box folder and turns them into a structured report. It pulls out fields such as vendor, invoice number, dates, line items, totals, parties, signatures and liability clauses, then flags problems: totals that do not add up, due dates before issue dates, overdue invoices, duplicate invoice numbers, contract end dates before the start date, missing signatures, and missing liability or renewal-notice clauses.

The review runs on a Fly.io Sprite. Every Box call goes through the Sprites Box connector gateway, so the Box token stays in the connector and never lands on the Sprite or in this repository.

## Quick start (no keys)

Requires Node.js 20+ and Python 3. `pdftotext` (poppler-utils) is optional and only needed for PDF files.

```bash
npm start
# open http://127.0.0.1:8080
```

The default mode is a local sandbox. It keeps a stand-in Sprite directory on disk and serves a local Box gateway that speaks the same paths as the real connector gateway, preloaded with seven sample documents in `samples/`. Press **Run review** to:

1. prepare the sprite and copy the review worker onto it,
2. list and download the folder through the gateway,
3. extract fields and run the checks,
4. write `paperlane-review-report.md` and `paperlane-review-report.json` back into the folder.

You can add your own text document from the folder panel, filter findings by severity, click a document to see its extracted fields, and download the report as Markdown or JSON.

## Run the tests

```bash
npm test
```

## Live mode on Fly.io Sprites

1. Create a Fly.io account and an organization token for Sprites.
2. In the Sprites dashboard, add a **Box** connector, finish the Box authorization, and allow the sprite named `paperlane-review` (or sprites with the `paperlane` label) to use it. Copy the connector id.
3. Put the values in `.env` (see `.env.example`):

```bash
PAPERLANE_MODE=live
SPRITES_TOKEN=...
BOX_CONNECTION_ID=conn_...
BOX_FOLDER_ID=<dedicated-demo-folder-id>
PAPERLANE_ADMIN_TOKEN=<long-random-secret>
```

4. Start with the environment loaded, for example `node --env-file=.env src/server.js`.

In live mode the dashboard uses the Sprites REST API (`https://api.sprites.dev`) to create the sprite, write the worker with the filesystem API, run it with HTTP exec, and read the report back. The worker calls `SPRITE_GATEWAY_BASE`, which defaults to the Sprites 2 gateway `http://sprite.internal/v1/gateway`. For a Sprites 1 sprite set it to `https://api.sprites.dev/v1/gateway`.

Box uploads use the connector's `upload/files/content` and `upload/files/{id}/content` routes, while reading files and listing folders use `2.0/`. If the connector refuses the upload, Paperlane posts the Markdown report as a comment on the first reviewed document instead, and the dashboard still offers both downloads.

## Hosting the dashboard

`Dockerfile` and `fly.toml` package the dashboard as a small Fly.io app. The review itself still runs on the Sprite.

```bash
fly deploy --ha=false
fly secrets set PAPERLANE_MODE=live SPRITES_TOKEN=... BOX_CONNECTION_ID=... BOX_FOLDER_ID=... PAPERLANE_ADMIN_TOKEN=...
```

The sandbox gateway only accepts loopback connections, so a hosted dashboard should run in live mode.

### Public live dashboard

Set `BOX_FOLDER_ID` to a dedicated demo folder before exposing live mode. The dashboard then lists and reviews only that folder and rejects requests for any other folder. Without this setting, callers can still choose a folder, and the default is the Box root.

In live mode, deleting the sprite always requires `Authorization: Bearer <PAPERLANE_ADMIN_TOKEN>`. If no admin token is configured, deletion is disabled. When an admin token is configured, preparing a sprite directly and writing reports back to Box also require it. Visitors can still open the dashboard and run reviews on the locked folder; those public reviews return downloadable reports without writing to Box.

## HTTP API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Health check |
| GET | `/api/status` | Mode, sprite, connector and recent activity |
| GET | `/api/sprites` | List sprites |
| POST | `/api/sprites/ensure` | Create or reuse the review sprite |
| DELETE | `/api/sprites/current` | Delete the review sprite |
| GET | `/api/documents?folder_id=` | List the Box folder |
| POST | `/api/reviews` | Run a review (`{"folder_id": "...", "publish": true}`) |
| GET | `/api/reviews` | List reviews from this session |
| GET | `/api/reviews/:id`, `.md`, `.json` | Read or download one review |
| POST | `/api/sandbox/upload` | Add a document (sandbox only) |
| POST | `/api/sandbox/reset` | Restore the sample folder (sandbox only) |

## Layout

```
src/server.js              HTTP server, REST API, review orchestration
src/sprites.js             Sprite lifecycle adapters (sandbox and Sprites API)
src/sandboxBox.js          Local Box gateway for sandbox mode
src/worker/review_worker.py  Review worker that runs on the sprite (Python standard library)
public/                    Dashboard
samples/                   Sample invoices, contracts and notes
test/                      Unit and integration tests
```

## Limits

- Text extraction expects labelled fields such as `Invoice Number:` and pipe-separated line items. Scanned PDFs without a text layer are skipped.
- Checks are rule based, so unusual layouts may be reported as missing fields rather than guessed.
- Live mode has been verified on Sprites 2 with the Box connector, including reading documents and writing reports back to Box.

## License

MIT
