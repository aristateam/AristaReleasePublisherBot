# AristaReleasePublisherBot

Telegram bot for manually publishing APK files from GitHub Releases to a Telegram channel.

## How it works

- Cloudflare Worker receives Telegram commands and stores the release list/progress in Cloudflare KV.
- GitHub Actions downloads APKs and sends them to the Telegram channel.
- Publishing starts only when someone sends `/publish`; there is no automatic schedule.
- Commands are available to everyone who can reach the bot.

## Cloudflare setup

The Worker needs one KV binding:

- Variable name: `RELEASES`
- Namespace: the KV namespace created for this bot.

Set this ordinary variable:

- `GH_REPOSITORY` = `aristateam/AristaReleasePublisherBot`

Set these two Worker secrets:

- `BOT_TOKEN`: token from BotFather.
- `GH_DISPATCH_TOKEN`: GitHub token with Actions/Contents write access to this repository, used only to start the publishing workflow.

The Worker uses `BOT_TOKEN` to authenticate its internal progress requests too; there is no separate internal secret or webhook secret.

Deploy the Worker, then set the Telegram webhook to:

`https://YOUR-WORKER.workers.dev/telegram`

Use the BotFather token in the Telegram setWebhook API call. No `secret_token` parameter is required.

## GitHub Actions setup

Add these repository Actions secrets:

- `BOT_TOKEN`: the same BotFather token.
- `CHANNEL_ID`: destination channel ID (often starts with `-100`) or public channel username such as `@channelname`.
- `WORKER_URL`: Worker base URL, without `/telegram`.

Optional:

- `GH_RELEASE_TOKEN`: only needed if the release assets are in a different private GitHub repository.

## Use

1. Send `/newrelease` to the bot.
2. Send direct GitHub Release asset URLs, one per line. You can send multiple messages.
3. Send `/status` to view the list and progress.
4. Send `/publish` to publish the APKs.
5. If a batch fails, fix the cause and send `/publish` again; saved progress resumes from the first unsent batch.
6. Send `/cancel` to discard a collection before publishing starts.

Files are sent in groups of up to 10. Telegram's Bot API file-size limit applies to each file. Temporary downloads are deleted after each batch. Source files on GitHub and files already sent to Telegram are never deleted.

## Commands

- `/newrelease` — start a new list.
- `/publish` — publish the collected files.
- `/status` — show current status.
- `/cancel` — cancel a list before publishing.
- `/help` — show help.

## Security note

Anyone who can message the bot can operate it, as requested. Keep the bot token and GitHub token private.