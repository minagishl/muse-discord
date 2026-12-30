import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  DiscordApiError,
  DiscordClient,
  DiscordRateLimitError,
  requireSnowflake,
} from './discord-api'

const textChannelTypes = new Set([0, 5])
const messageTypes = new Set([0, 19])

export type Config = {
  botUserId: string
  guildIds: string[]
  ownerUserIds: Set<string>
  triggerChannelIds: Set<string>
  excludedChannelIds: Set<string>
  triggerWords: string[]
  enableDirectMessages: boolean
  maxPagesPerChannel: number
}

export type Channel = {
  id: string
  name: string
  guildId: string | null
  dm: boolean
}

export type PollResult = {
  triggers: Record<string, unknown>[]
  errors: Record<string, unknown>[]
}

type State = {
  channels: Record<string, string>
  last_seen: Record<string, string>
  backoff_until?: number
}

export function parseConfig(raw: Record<string, any>): Config {
  const snowflakes = (name: string, required = false): string[] => {
    const value = raw[name] ?? []
    if (!Array.isArray(value) || (required && value.length === 0)) {
      throw new Error(`${name} must be ${required ? 'a non-empty ' : 'a '}list`)
    }
    return value.map((item) => requireSnowflake(String(item), name))
  }
  const triggerWords = raw.trigger_words ?? ['Muse']
  if (
    !Array.isArray(triggerWords) ||
    triggerWords.some((word) => typeof word !== 'string' || !word.trim())
  ) {
    throw new Error('trigger_words must be a list of non-empty strings')
  }
  const maxPages = Number(raw.max_pages_per_channel ?? 10)
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 50) {
    throw new Error('max_pages_per_channel must be between 1 and 50')
  }
  return {
    botUserId: requireSnowflake(String(raw.bot_user_id ?? ''), 'bot user id'),
    guildIds: snowflakes('guild_ids', true),
    ownerUserIds: new Set(snowflakes('owner_user_ids')),
    triggerChannelIds: new Set(snowflakes('trigger_channel_ids')),
    excludedChannelIds: new Set(snowflakes('excluded_channel_ids')),
    triggerWords: triggerWords.map((word: string) => word.trim()),
    enableDirectMessages: raw.enable_direct_messages !== false,
    maxPagesPerChannel: maxPages,
  }
}

export class Poller {
  readonly #statePath: string
  readonly #dmRegistryPath: string
  readonly #now: number

  constructor(
    private readonly client: Pick<DiscordClient, 'channels' | 'messages'>,
    private readonly config: Config,
    private readonly stateDir: string,
    now = Date.now() / 1000,
  ) {
    this.#statePath = join(stateDir, 'state.json')
    this.#dmRegistryPath = join(stateDir, 'dm-channels.json')
    this.#now = now
  }

  async run(options: { init?: boolean; dryRun?: boolean } = {}): Promise<PollResult> {
    const state = await this.#loadState()
    const result: PollResult = { triggers: [], errors: [] }
    if (!options.init && Number(state.backoff_until ?? 0) > this.#now) {
      result.errors.push({
        channel_id: null,
        error: 'rate-limit backoff is active',
        retry_after: Number(state.backoff_until) - this.#now,
      })
      return result
    }

    let channels: Channel[]
    try {
      channels = await this.#discoverChannels(result)
    } catch (error) {
      if (!(error instanceof DiscordRateLimitError)) throw error
      state.backoff_until = this.#now + error.retryAfter
      result.errors.push({
        channel_id: null,
        error: 'rate limited by discord',
        retry_after: error.retryAfter,
      })
      if (options.init || !options.dryRun) await this.#saveState(state)
      return result
    }

    state.channels = Object.fromEntries(
      channels.map((channel) => [channel.id, channel.name]),
    )
    for (const channel of channels) {
      try {
        const cursor = state.last_seen[channel.id]
        if (cursor === undefined) {
          state.last_seen[channel.id] = await this.#latestMessageId(channel.id)
          continue
        }
        const messages = await this.#messagesAfter(channel.id, cursor)
        if (messages.length === 0) continue
        const newest = messages.reduce(
          (max, message) => (BigInt(message.id) > max ? BigInt(message.id) : max),
          0n,
        )
        if (options.init || !options.dryRun) {
          state.last_seen[channel.id] = newest.toString()
        }
        if (options.init) continue
        for (const message of [...messages].sort((a, b) =>
          BigInt(a.id) < BigInt(b.id) ? -1 : 1,
        )) {
          const reasons = this.classify(message, channel)
          if (reasons.length > 0) {
            result.triggers.push(triggerPayload(message, channel, reasons))
          }
        }
      } catch (error) {
        if (error instanceof DiscordRateLimitError) {
          state.backoff_until = this.#now + error.retryAfter
          result.errors.push({
            channel_id: channel.id,
            error: 'rate limited by discord',
            retry_after: error.retryAfter,
          })
          break
        }
        result.errors.push({
          channel_id: channel.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (options.init || !options.dryRun) await this.#saveState(state)
    return result
  }

  classify(message: any, channel: Channel): string[] {
    const author = message.author ?? {}
    if (
      String(author.id ?? '') === this.config.botUserId ||
      author.bot ||
      message.webhook_id ||
      !messageTypes.has(message.type ?? 0)
    ) {
      return []
    }
    const reasons: string[] = []
    const mentionedIds = new Set(
      (message.mentions ?? []).map((user: any) => String(user.id)),
    )
    if (channel.dm) reasons.push('direct_message')
    if (mentionedIds.has(this.config.botUserId)) reasons.push('bot_mention')
    if (String(message.referenced_message?.author?.id ?? '') === this.config.botUserId) {
      reasons.push('reply_to_bot')
    }
    if ([...mentionedIds].some((id) => this.config.ownerUserIds.has(id))) {
      reasons.push('owner_mention')
    }
    if (this.config.triggerChannelIds.has(channel.id)) {
      reasons.push('trigger_channel')
    }
    if (!this.config.excludedChannelIds.has(channel.id)) {
      const content = String(message.content ?? '').toLocaleLowerCase()
      if (
        this.config.triggerWords.some((word) =>
          content.includes(word.toLocaleLowerCase()),
        )
      ) {
        reasons.push('trigger_word')
      }
    }
    return reasons
  }

  async #discoverChannels(result: PollResult): Promise<Channel[]> {
    const channels: Channel[] = []
    for (const guildId of this.config.guildIds) {
      try {
        const guildChannels = await this.client.channels(guildId)
        for (const channel of guildChannels) {
          if (textChannelTypes.has(channel.type)) {
            channels.push({
              id: String(channel.id),
              name: String(channel.name ?? channel.id),
              guildId,
              dm: false,
            })
          }
        }
      } catch (error) {
        if (error instanceof DiscordRateLimitError) throw error
        result.errors.push({
          channel_id: null,
          guild_id: guildId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (this.config.enableDirectMessages) {
      channels.push(...(await this.#dmChannels()))
    }
    return channels
  }

  async #dmChannels(): Promise<Channel[]> {
    try {
      const registry = JSON.parse(await readFile(this.#dmRegistryPath, 'utf8'))
      if (!Array.isArray(registry)) return []
      return registry
        .filter((item) => item?.channel_id)
        .map((item) => ({
          id: String(item.channel_id),
          name: `DM:${item.recipient || 'unknown'}`,
          guildId: null,
          dm: true,
        }))
    } catch {
      return []
    }
  }

  async #latestMessageId(channelId: string): Promise<string> {
    const messages = await this.client.messages(channelId, 1)
    return messages[0] ? String(messages[0].id) : '0'
  }

  async #messagesAfter(channelId: string, cursor: string): Promise<any[]> {
    const messages: any[] = []
    let after = cursor
    for (let page = 0; page < this.config.maxPagesPerChannel; page++) {
      const batch = await this.client.messages(channelId, 100, after)
      if (batch.length === 0) break
      messages.push(...batch)
      after = batch.reduce(
        (max: string, message: any) =>
          BigInt(message.id) > BigInt(max) ? String(message.id) : max,
        after,
      )
      if (batch.length < 100) break
    }
    return messages
  }

  async #loadState(): Promise<State> {
    try {
      const state = JSON.parse(await readFile(this.#statePath, 'utf8'))
      return {
        channels: state.channels ?? {},
        last_seen: state.last_seen ?? {},
        backoff_until: state.backoff_until,
      }
    } catch {
      return { channels: {}, last_seen: {} }
    }
  }

  async #saveState(state: State): Promise<void> {
    await mkdir(this.stateDir, { recursive: true })
    const temporary = `${this.#statePath}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`)
    await rename(temporary, this.#statePath)
  }
}

function triggerPayload(
  message: any,
  channel: Channel,
  reasons: string[],
): Record<string, unknown> {
  return {
    channel_id: channel.id,
    channel_name: channel.name,
    guild_id: channel.guildId,
    message_id: String(message.id),
    author: message.author?.username ?? '',
    author_id: String(message.author?.id ?? ''),
    content: String(message.content ?? '').slice(0, 500),
    reasons,
    is_direct_message: channel.dm,
  }
}

async function main(args: string[]): Promise<number> {
  const stateDir =
    process.env.MUSE_DISCORD_STATE_DIR ??
    join(homedir(), 'hooks/state/discord-bot')
  const configPath =
    process.env.MUSE_DISCORD_CONFIG ?? join(stateDir, 'config.json')
  const config = parseConfig(JSON.parse(await readFile(configPath, 'utf8')))
  const client = new DiscordClient({
    dmRegistryPath: join(stateDir, 'dm-channels.json'),
  })
  const result = await new Poller(client, config, stateDir).run({
    init: args.includes('--init'),
    dryRun: process.env.DRY === '1',
  })
  if (result.errors.length > 0) {
    console.error(JSON.stringify({ errors: result.errors }))
  }
  if (result.triggers.length > 0) {
    console.log(JSON.stringify({ triggers: result.triggers }))
  }
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(JSON.stringify({ error: String(error) }))
    process.exitCode = 1
  }
}
