# AristaReleasePublisherBot

Telegram bot for manually publishing GitHub Release APK assets to a Telegram channel.

The bot uses **Cloudflare Worker + KV** for Telegram commands and temporary session state. **GitHub Actions** performs the long-running downloads and Telegram uploads. This avoids relying on Cloudflare Worker background execution for large files. No D1, Cloudflare Queues, or Workflows are used.

Publishing is never scheduled or automatic: the authorized administrator must explicitly send `/publish` in Telegram.

## Features

- Admin-only Telegram commands: `/newrelease`, `/publish`, `/cancel`, `/status`, `/help`.
- Accepts any number of GitHub Release asset links across multiple messages; no application-level file-count cap is set.
- One link per line; each APK receives an automatic caption containing only its AristaVpn version and architecture (for example, `AristaVpn 2.0 | ARM64-v8a`).
- Every file caption ends with `======`. After the final file, the bot posts a footer containing `@aristapanel` and a blockquoted, clickable `گیتهاب پروژه` link to the AristaVpn Android repository.
- Sends files as Telegram media groups of up to 10 documents. A final single file uses `sendDocument`.
- Each file has its own caption.
- KV stores the release list and current progress. If a batch fails, the unsent items remain available for retry with `/publish`.
- After successful completion, the release session is deleted from KV.
- Downloaded APKs are held in a temporary directory on the GitHub Actions runner. The directory is removed after each batch, and the hosted runner is discarded after the job.
- Original GitHub Release assets and files already sent to Telegram are never deleted.

## Platform limits

Telegram Bot API currently permits uploads up to **50 MB per file**. This is a Telegram limit, not a limit on the number of links accepted by the bot.

Cloudflare KV has a maximum value size, so an extremely large release manifest may eventually reach the storage provider's own limit. The bot does not impose a separate fixed number of files.

## Requirements

- Cloudflare account with Workers and KV enabled.
- GitHub repository access to configure Actions secrets and a fine-grained GitHub token.
- Telegram bot token from BotFather.
- A Telegram channel where the bot is an administrator with permission to post.
- Numeric Telegram user ID(s) for authorized administrator(s).

## 1. Create the KV namespace

Run from the repository directory:

```bash
npx wrangler kv namespace create RELEASES
```

Copy the returned namespace ID into `wrangler.toml`, replacing `REPLACE_WITH_KV_NAMESPACE_ID`.

## 2. Configure Cloudflare Worker

Edit `wrangler.toml`:

- `ADMIN_IDS`: comma-separated numeric Telegram user IDs allowed to control the bot.
- `GH_REPOSITORY`: repository containing this project; the default is `aristateam/AristaReleasePublisherBot`.
- `RELEASES`: KV namespace ID created in step 1.

Create these Worker secrets:

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put INTERNAL_SECRET
npx wrangler secret put GH_DISPATCH_TOKEN
```

Secret purposes:

- `BOT_TOKEN`: Telegram bot token; used by the Worker for administrator replies.
- `WEBHOOK_SECRET`: long random secret used to authenticate Telegram webhook requests. Use only letters, digits, underscores, and hyphens.
- `INTERNAL_SECRET`: long random secret shared between the Worker and GitHub Actions to protect internal session/progress endpoints.
- `GH_DISPATCH_TOKEN`: fine-grained GitHub token with **Contents: read and write** permission for this repository. It is used only to dispatch the publish workflow.

Do not commit real secrets to Git.

## 3. Configure GitHub Actions secrets

In GitHub, open **Settings → Secrets and variables → Actions → New repository secret** and add:

| Secret | Value |
|---|---|
| `BOT_TOKEN` | Same Telegram bot token |
| `CHANNEL_ID` | Numeric channel ID (usually starts with `-100`) or public channel username such as `@arista_updates` |
| `WORKER_URL` | Deployed Worker base URL, without `/telegram` |
| `INTERNAL_SECRET` | Exactly the same value configured in Cloudflare Worker |

Optional:

- `GH_RELEASE_TOKEN`: GitHub token with read access to a different private repository hosting the Release assets. If the assets are in this repository, the workflow uses its built-in read-only `GITHUB_TOKEN`.

## 4. Deploy the Worker

```bash
npm install
npm run deploy
```

The deployed Worker root URL should return JSON with `"ok":true`.

## 5. Register Telegram webhook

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

## 6. Use the bot

1. Send `/newrelease`.
2. Send GitHub Release asset URLs. You can send multiple URLs in one message, one URL per line, or send them in separate messages.
3. Captions are generated automatically from each APK filename; include the version and architecture in the filename.
4. Send `/status` to review the collected list and progress.
5. Send `/publish` to start publishing. This triggers the GitHub Actions workflow.
6. If a batch fails, fix the underlying issue and send `/publish` again. The saved cursor resumes from the first unsent batch.
7. Send `/cancel` to discard a collection before publishing starts.

Only users whose numeric Telegram IDs appear in `ADMIN_IDS` can operate the bot.

## Cleanup and retry behavior

- KV session data is stored with a 24-hour safety TTL.
- After every batch, the workflow saves its progress in KV.
- After all files are confirmed sent, the Worker deletes the release session from KV.
- If a batch fails, the Worker retains the session and progress for retry.
- The Python publisher uses a temporary directory for each batch; it is deleted automatically after upload or failure. GitHub-hosted runners are ephemeral and discarded after the job.
- The bot never deletes source files from GitHub or messages/files already published to Telegram.

As with any remote upload, if Telegram accepts a media group but the connection fails before the response is received, the remote result can be ambiguous. Check the channel before retrying in that rare case to avoid a duplicate group.

## Supported links and captions

The first version accepts direct HTTPS GitHub Release asset URLs whose path contains `/releases/download/`. GitHub redirects to release-asset hosts are followed and validated.

Default captions are derived from filenames. Common Android architectures are recognized, including `arm64-v8a`, `armeabi-v7a`, `x86_64`, `x86`, and `universal`.

## Security

- Keep `.dev.vars`, `.env`, and all real secrets out of Git.
- Rotate any token immediately if it is ever committed or shared.
- Keep the repository private if you prefer to keep implementation details private.
