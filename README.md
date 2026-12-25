# AristaReleasePublisherBot

Telegram bot for manually publishing GitHub Release APK assets to a Telegram channel.

The bot runs as a Cloudflare Worker and stores temporary release-session data in Cloudflare KV. It does not publish on a schedule. Publishing starts only after an authorized administrator sends `/publish`.

## Features

- Admin-only commands: `/newrelease`, `/publish`, `/cancel`, `/status`, `/help`.
- Accepts any number of GitHub Release asset links across multiple Telegram messages.
- One link per line. Use `URL | caption` to set an individual caption.
- Generates a caption from the filename when no caption is supplied.
- Sends documents in Telegram media groups of up to 10 files. A final single file is sent with `sendDocument`.
- Streams file content through the Worker rather than buffering an entire group in memory.
- Saves progress in KV. If a batch fails, unsent items and the cursor remain available for retry with `/publish`.
- After successful completion, deletes the release session and temporary webhook de-duplication keys for that administrator.
- Never deletes original GitHub Release assets or files already sent to Telegram.

## Requirements

- Cloudflare account with Workers and KV enabled.
- Telegram bot token from BotFather.
- A Telegram channel where the bot is an administrator with permission to post messages.
- Numeric Telegram user ID(s) for authorized administrator(s).
- GitHub token only if release assets are private or GitHub requires authenticated access.

Telegram Bot API currently permits uploads up to 50 MB per file. This is a Telegram platform limit, not a limit on the number of links accepted by this bot. Cloudflare Workers have a 128 MB isolate memory limit; the implementation streams file bodies to avoid buffering an entire group in memory.

## 1. Create the KV namespace

Run:

```bash
npx wrangler kv namespace create RELEASES
```

Copy the returned namespace ID into `wrangler.toml`, replacing `REPLACE_WITH_KV_NAMESPACE_ID`.

For local development, create a preview namespace:

```bash
npx wrangler kv namespace create RELEASES --preview
```

Add the returned preview ID as `preview_id` under the `[[kv_namespaces]]` block if using `wrangler dev`.

## 2. Configure variables and secrets

Edit `[vars]` in `wrangler.toml`:

- `WORKER_URL`: deployed Worker URL, such as `https://arista-release-publisher-bot.<your-subdomain>.workers.dev`.
- `ADMIN_IDS`: comma-separated numeric Telegram user IDs.
- `CHANNEL_ID`: channel numeric ID (usually begins with `-100`) or public channel username such as `@arista_updates`.

Set secrets; do not commit them:

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put INTERNAL_SECRET
npx wrangler secret put WEBHOOK_SECRET
```

Generate strong random values for `INTERNAL_SECRET` and `WEBHOOK_SECRET`. Telegram webhook secret tokens may contain letters, digits, underscores, and hyphens.

Optional:

```bash
npx wrangler secret put GITHUB_TOKEN
```

Never put real tokens in `wrangler.toml`, `.dev.vars.example`, or source code.

## 3. Deploy

```bash
npm install --save-dev wrangler
npx wrangler deploy
```

Opening the Worker root URL should return JSON with `"ok":true`.

## 4. Register the Telegram webhook

Set the webhook URL to `https://YOUR_WORKER_DOMAIN/telegram`:

```bash
curl -X POST "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -d "url=https://YOUR_WORKER_DOMAIN/telegram" \
  -d "secret_token=$WEBHOOK_SECRET"
```

Check it:

```bash
curl "https://api.telegram.org/bot$BOT_TOKEN/getWebhookInfo"
```

The bot must be an administrator in the destination channel with permission to post.

## 5. Use the bot

1. Send `/newrelease`.
2. Send GitHub Release asset URLs. You can send multiple URLs in one message, one URL per line.
3. For an individual caption, use `URL | Your caption`.
4. Send `/status` to review the collected list and progress.
5. Send `/publish` to start publishing.
6. If a batch fails, fix the underlying issue and send `/publish` again. Previously completed batches are not intentionally sent again.
7. Send `/cancel` to discard a collection before publishing starts.

Only users whose numeric Telegram IDs appear in `ADMIN_IDS` can operate the bot.

## Cleanup and retention

The release session is stored in KV with a 24-hour safety TTL. After all files are confirmed sent, the bot deletes the session and temporary update de-duplication keys for that administrator. If publishing fails, the session is retained so unsent files can be retried. The TTL prevents abandoned sessions from remaining indefinitely.

The bot never deletes source files from GitHub or messages/files already published to Telegram.

## Supported links and captions

The first version accepts direct HTTPS GitHub Release asset URLs whose path contains `/releases/download/`. GitHub redirects to release-asset hosts are followed and validated.

Default captions are derived from filenames. Common Android architectures are recognized, including `arm64-v8a`, `armeabi-v7a`, `x86_64`, `x86`, and `universal`.

## Security

- Keep `.dev.vars`, `.env`, and real secrets out of Git.
- Rotate any token immediately if it is ever committed or shared.
- Keep the repository private if you prefer to keep implementation details private.
