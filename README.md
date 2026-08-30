# FileStreamBot — Cloudflare Worker

Telegram file-to-link bot. Send a file, get direct streaming and download URLs
with seeking and resumable-download support.

**Large files up to 2000 MB** work by routing every Telegram call through your
own [telegram-bot-api](https://github.com/tdlib/telegram-bot-api) server. That
server is the only way past the cloud Bot API's hard 20 MB `getFile` limit — the
Worker itself cannot lift it.

| Setup | Max file size |
|---|---|
| `TELEGRAM_API_BASE` unset (api.telegram.org) | 20 MB |
| `TELEGRAM_API_BASE` → your own Bot API server | 2000 MB |

Storage is Cloudflare D1. The old MongoDB Atlas Data API path was removed
because that service was retired in September 2024.

---

## 1. Run a Bot API server

You need a small VPS with disk space for the files Telegram caches locally.
Budget roughly the size of your largest file plus headroom; 40 GB is comfortable.

Get an `api_id` and `api_hash` from <https://my.telegram.org> (these are app
credentials, not your bot token).

```bash
docker run -d --name telegram-bot-api --restart unless-stopped \
  -p 127.0.0.1:8081:8081 \
  -e TELEGRAM_API_ID=<your_api_id> \
  -e TELEGRAM_API_HASH=<your_api_hash> \
  -e TELEGRAM_LOCAL=1 \
  -v /srv/telegram-bot-api:/var/lib/telegram-bot-api \
  aiogram/telegram-bot-api:latest
```

`TELEGRAM_LOCAL=1` is what raises the download limit and makes `getFile` return
paths for large files.

Put HTTPS in front of it — the Worker cannot call a plain-HTTP origin, and the
bot token travels in the URL path. With Caddy this is two lines:

```caddyfile
botapi.example.com {
    reverse_proxy localhost:8081
}
```

Verify before continuing:

```bash
curl "https://botapi.example.com/bot<YOUR_TOKEN>/getMe"
```

**Security note:** anyone who can reach this host and knows your bot token has
full control of your bot. The port binding above keeps `:8081` on localhost so
only the proxy can reach it; keep TLS on and firewall the box.

### Switching an existing bot

A bot can only talk to one Bot API server at a time. If the bot has ever used
api.telegram.org, log it out there first or the local server will refuse it:

```bash
curl "https://api.telegram.org/bot<YOUR_TOKEN>/logOut"
```

## 2. Create the database

```bash
npm install
npx wrangler d1 create filestreambot
```

Copy the printed `database_id` into `wrangler.toml`, then apply the schema:

```bash
npm run db:migrate
```

## 3. Configure

Edit the `[vars]` block in `wrangler.toml`:

| Variable | Notes |
|---|---|
| `OWNER_ID` | Your Telegram user id, from [@userinfobot](https://t.me/userinfobot) |
| `WORKER_URL` | Public URL of the Worker. **Must include `https://`** |
| `TELEGRAM_API_BASE` | Your Bot API server, e.g. `https://botapi.example.com` |
| `PUBLIC_MODE` | `"true"` to open the bot to everyone, otherwise owner only |
| `LINK_TTL_DAYS` | Link lifetime in days; `"0"` never expires |

Secrets never go in `wrangler.toml`:

```bash
npx wrangler secret put BOT_TOKEN        # from @BotFather
npx wrangler secret put WEBHOOK_SECRET   # openssl rand -hex 32
```

## 4. Deploy and register the webhook

```bash
npm run deploy
```

Point Telegram at the Worker using the same secret you just stored. Note this
call goes to **your** Bot API server, not api.telegram.org:

```bash
curl -X POST "https://botapi.example.com/bot<YOUR_TOKEN>/setWebhook" \
  -H 'Content-Type: application/json' \
  -d '{
        "url": "https://<your-worker>.workers.dev/webhook",
        "secret_token": "<the WEBHOOK_SECRET you set>",
        "allowed_updates": ["message"]
      }'
```

The Worker rejects any webhook request without a matching secret, so this step
is required, not optional.

## 5. Verify

```bash
curl https://<your-worker>.workers.dev/health
```

`maxFileSize` should read `1.95 GB`. If it says `20 MB`, `TELEGRAM_API_BASE` is
not being picked up.

Then send the bot a large video and confirm seeking works:

```bash
curl -r 0-1023 -o /dev/null -D - https://<your-worker>.workers.dev/dl/<id>
```

Expect `206`, a `Content-Range` header, and 1024 bytes.

---

## Local development

```bash
npm run db:migrate:local
npm run dev      # http://localhost:8787
npm test
```

For local runs put secrets in `.dev.vars` (gitignored):

```
BOT_TOKEN=123:abc
WEBHOOK_SECRET=dev-secret
```

## Endpoints

| Route | Purpose |
|---|---|
| `GET /`, `GET /health` | Status and effective size limit |
| `POST /webhook` | Telegram updates; requires the secret header |
| `GET`/`HEAD` `/watch/:id` | Inline playback |
| `GET`/`HEAD` `/dl/:id` | Attachment download |

Both file routes support `Range`, return `206` with a correct `Content-Range`,
and answer `416` for unsatisfiable ranges. Because the Bot API file endpoint does
not reliably honour `Range`, the Worker streams and slices the body itself rather
than advertising range support it cannot deliver.

## Bot commands

| Command | Who |
|---|---|
| `/start`, `/help` | Anyone allowed to use the bot |
| `/stats` | Owner only |

## Rotating credentials

If a token or database password was ever committed, treat it as compromised.
Revoke the bot token via `@BotFather` → `/revoke` and rotate any database user
before deploying.

## Design notes and limits

- **Link ids** are 96 bits of CSPRNG output. There is no per-file access control;
  anyone holding a link can fetch the file. Use `LINK_TTL_DAYS` if that matters.
- **Worker CPU time** is not consumed while bytes stream through, so large files
  do not hit CPU limits. Throughput is bound by your Bot API server's bandwidth.
- **Files live on your Bot API server's disk.** Telegram does not clean this up
  in local mode; prune `/srv/telegram-bot-api` on a schedule.
- **`file_id` values can rotate.** The Worker calls `getFile` per request instead
  of caching paths, and re-sending a file refreshes the stored id.
- **Range requests need a known size.** Telegram omits `file_size` for some
  media; those files still download but return `416` for range requests.
