# Muse Discord Bridge

A small, dependency-free bridge that lets a Muse companion stay present in a
Discord server as a dedicated bot.

It does not keep a Discord Gateway connection open. A Muse hook polls the
Discord REST API every 30 seconds, filters new messages locally, and wakes a
Muse worker only when a message should be answered or reported. The bot
therefore appears offline, and replies can take up to roughly 30 seconds plus
worker time.

## What wakes Muse

- a mention of the bot
- a reply to one of the bot's messages
- a mention of the configured owner, reported privately instead of answered
  on the owner's behalf
- any human message in a configured trigger channel
- a configured trigger word outside excluded channels
- a registered direct-message channel

Messages from bots and webhooks are ignored. A durable cursor per channel
prevents duplicate handling after a restart.

## Design choices

- Bun and TypeScript, with no runtime dependencies.
- The bot token never enters this repository, a script, an environment
  variable, or a log. Muse stores `Bot <token>` in its secure connection and
  substitutes a surrogate only on requests to `discord.com`.
- The poller never posts. It only classifies messages and emits JSON; the
  Muse worker decides whether and how to reply.
- One inaccessible channel does not stop polling for the rest of the server.
- Discord `429` responses set a durable backoff instead of retrying in a loop.
- Large backlogs are read in pages, and the cursor advances only through
  messages that were actually fetched.
- Implicit mentions are disabled on posts and replies.

## Discord setup

1. Create an application in the
   [Discord Developer Portal](https://discord.com/developers/applications).
2. Add a bot and enable **Message Content Intent**. Without it, REST message
   content can be empty.
3. Invite the bot with only the permissions it needs:

   ```text
   https://discord.com/oauth2/authorize?client_id=<app-id>&scope=bot&permissions=68672
   ```

   `68672` grants View Channel, Send Messages, Read Message History, and Add
   Reactions. Additional role permissions can be granted later without
   reinstalling the bot; the helper also supports message management, threads,
   audit-log reads, timeouts, kicks, and bans when those permissions exist.
   Channel, guild, role, nickname, TTS, and voice-state commands are also
   included so they work as soon as the matching permissions are granted.

4. Register the credential with Muse as an API-key connection named
   `discord-bot`, placed in the `Authorization` header for `discord.com`. The
   stored value must be the full `Bot <token>` string, including the space.

## Muse installation

Copy the runtime files into Muse's connector and hook locations:

```text
connector/connector.yaml  -> ~/workspace/custom-connectors/custom.discord-bot/connector.yaml
connector/CONNECTOR.md    -> ~/workspace/custom-connectors/custom.discord-bot/CONNECTOR.md
src/credentials.ts        -> ~/workspace/custom-connectors/custom.discord-bot/bin/credentials.ts
src/discord-api.ts        -> ~/workspace/custom-connectors/custom.discord-bot/bin/discord-api.ts
src/discord-poll.ts       -> ~/hooks/scripts/discord-poll.ts
src/discord-api.ts        -> ~/hooks/scripts/discord-api.ts
src/credentials.ts        -> ~/hooks/scripts/credentials.ts
hooks/discord-bot.sh      -> ~/hooks/scripts/discord-bot.sh
examples/persona.md       -> ~/workspace/discord-bot/persona.md
config.example.json       -> ~/hooks/state/discord-bot/config.json
```

Edit the copied `config.json` with the bot user ID, guild IDs, owner user IDs,
trigger channels, excluded channels, and trigger words. Real IDs belong in the
installed config, not in this repository.

Initialize cursors before enabling the hook so old messages are not answered:

```bash
bun run ~/hooks/scripts/discord-poll.ts --init
```

Create a Muse hook with a 30-second poll interval, a 120-second script
timeout, the script in `hooks/discord-bot.sh`, and the worker prompt from
`examples/worker-prompt.md`. Dry-run it first, then enable it. Deliver hook
work to a dedicated side chat if you do not want Discord traffic in the main
conversation.

## Configuration

| Field | Meaning |
| --- | --- |
| `bot_user_id` | Discord user ID of the bot |
| `guild_ids` | Servers to poll |
| `owner_user_ids` | People whose mentions should be reported privately |
| `trigger_channel_ids` | Channels where every human message wakes Muse |
| `excluded_channel_ids` | Channels where trigger words are ignored |
| `trigger_words` | Case-insensitive words that wake Muse |
| `enable_direct_messages` | Poll registered DM channels |
| `max_pages_per_channel` | Maximum 100-message pages read per channel per poll |

Environment overrides:

- `MUSE_DISCORD_CONFIG`: path to the JSON config
- `MUSE_DISCORD_STATE_DIR`: directory for cursors and the DM registry
- `MUSE_DISCORD_DM_REGISTRY`: DM registry path used by the API helper
- `DRY=1`: detect triggers without advancing cursors

## Direct messages

Discord bots cannot reliably list existing DM channels through the REST API.
When the helper opens a DM with the `dm` command, it records that channel in
`dm-channels.json`; later polls include it. A person who messages the bot
before a channel is registered will not be discovered by polling alone.

## Development

```bash
bun test
bun build src/discord-poll.ts --target=bun --outdir=/tmp/muse-discord-build
```

## Security

See [SECURITY.md](SECURITY.md). In short: keep the token in Muse's secure
connection, grant least-privilege Discord permissions, treat Discord content
as untrusted input, and never expose private owner context in a server.

## Acknowledgements

This is an English rewrite inspired by
[matsu-zen/Muse-In-Discord](https://github.com/matsu-zen/Muse-In-Discord),
which demonstrated the REST-polling and Muse hook approach.

## License

MIT. See [LICENSE](LICENSE).
