import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { authorizationSurrogate } from './credentials'

const apiBase = 'https://discord.com/api/v10'
const credentialName = 'custom.discord-bot'
const allowedHosts = ['discord.com']
const snowflakePattern = /^[0-9]{5,30}$/

export type ApiResponse = {
  status: number
  data: unknown
}

export type Transport = (request: Request) => Promise<ApiResponse>

export class DiscordApiError extends Error {
  constructor(
    readonly status: number,
    readonly payload: unknown,
  ) {
    super(`discord api request failed with status ${status}`)
  }
}

export class DiscordRateLimitError extends DiscordApiError {
  constructor(
    payload: unknown,
    readonly retryAfter: number,
  ) {
    super(429, payload)
    this.message = 'rate limited by discord'
  }
}

export function requireSnowflake(value: string, label = 'id'): string {
  if (!snowflakePattern.test(value)) {
    throw new Error(`invalid discord ${label}: ${value}`)
  }
  return value
}

function requireContent(value: string): string {
  if (!value.trim()) throw new Error('message content must not be empty')
  if (value.length > 2000) {
    throw new Error('message content must be at most 2000 characters')
  }
  return value
}

export class DiscordClient {
  readonly #transport: Transport
  readonly #dmRegistryPath: string

  constructor(options: { transport?: Transport; dmRegistryPath?: string } = {}) {
    this.#transport = options.transport ?? sendWithSurrogate
    this.#dmRegistryPath =
      options.dmRegistryPath ??
      process.env.MUSE_DISCORD_DM_REGISTRY ??
      join(homedir(), 'hooks/state/discord-bot/dm-channels.json')
  }

  async request(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    query?: Record<string, string | number>,
  ): Promise<any> {
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new Error('api path must be an absolute discord api path')
    }
    const url = new URL(apiBase + path)
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(key, String(value))
    }
    const request = new Request(url, {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': 'muse-discord/0.2.0',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
    })
    const response = await this.#transport(request)
    if (response.status === 429) {
      const retryAfter =
        response.data && typeof response.data === 'object'
          ? Number((response.data as Record<string, unknown>).retry_after ?? 1)
          : 1
      throw new DiscordRateLimitError(
        response.data,
        Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : 1,
      )
    }
    if (response.status >= 400) {
      throw new DiscordApiError(response.status, response.data)
    }
    return response.data
  }

  me(): Promise<any> {
    return this.request('GET', '/users/@me')
  }

  guilds(): Promise<any> {
    return this.request('GET', '/users/@me/guilds')
  }

  channels(guildId: string): Promise<any> {
    return this.request('GET', `/guilds/${requireSnowflake(guildId, 'guild id')}/channels`)
  }

  messages(channelId: string, limit = 10, after?: string): Promise<any> {
    return this.request(
      'GET',
      `/channels/${requireSnowflake(channelId, 'channel id')}/messages`,
      undefined,
      {
        limit: Math.max(1, Math.min(limit, 100)),
        ...(after ? { after: requireSnowflake(after, 'message id') } : {}),
      },
    )
  }

  post(channelId: string, content: string): Promise<any> {
    return this.request(
      'POST',
      `/channels/${requireSnowflake(channelId, 'channel id')}/messages`,
      { content: requireContent(content), allowed_mentions: { parse: [] } },
    )
  }

  reply(channelId: string, messageId: string, content: string): Promise<any> {
    return this.request(
      'POST',
      `/channels/${requireSnowflake(channelId, 'channel id')}/messages`,
      {
        content: requireContent(content),
        allowed_mentions: { parse: [], replied_user: false },
        message_reference: {
          message_id: requireSnowflake(messageId, 'message id'),
          fail_if_not_exists: false,
        },
      },
    )
  }

  typing(channelId: string): Promise<any> {
    return this.request(
      'POST',
      `/channels/${requireSnowflake(channelId, 'channel id')}/typing`,
    )
  }

  react(channelId: string, messageId: string, emoji: string): Promise<any> {
    const channel = requireSnowflake(channelId, 'channel id')
    const message = requireSnowflake(messageId, 'message id')
    return this.request(
      'PUT',
      `/channels/${channel}/messages/${message}/reactions/${encodeURIComponent(emoji)}/@me`,
    )
  }

  async openDm(recipientId: string): Promise<any> {
    const recipient = requireSnowflake(recipientId, 'user id')
    const channel = await this.request('POST', '/users/@me/channels', {
      recipient_id: recipient,
    })
    if (channel?.id) await this.#registerDm(channel, recipient)
    return channel
  }

  async sendDm(recipientId: string, content: string): Promise<any> {
    const channel = await this.openDm(recipientId)
    return this.post(String(channel.id), content)
  }

  async #registerDm(channel: any, recipientId: string): Promise<void> {
    let registry: any[] = []
    try {
      const parsed = JSON.parse(await readFile(this.#dmRegistryPath, 'utf8'))
      if (Array.isArray(parsed)) registry = parsed
    } catch {}
    const channelId = String(channel.id)
    if (registry.some((item) => item?.channel_id === channelId)) return
    registry.push({
      channel_id: channelId,
      recipient_id: recipientId,
      recipient: channel.recipients?.[0]?.username ?? '',
    })
    await mkdir(dirname(this.#dmRegistryPath), { recursive: true })
    const temporary = `${this.#dmRegistryPath}.tmp`
    await writeFile(temporary, `${JSON.stringify(registry, null, 2)}\n`)
    await rename(temporary, this.#dmRegistryPath)
  }
}

async function sendWithSurrogate(request: Request): Promise<ApiResponse> {
  const url = new URL(request.url)
  const auth = await authorizationSurrogate(credentialName, allowedHosts, url)
  const headers = new Headers(request.headers)
  headers.set(auth.header, auth.value)
  const response = await fetch(request, { headers, redirect: 'error' })
  const text = await response.text()
  let data: unknown = {}
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = { error: text }
    }
  }
  return { status: response.status, data }
}

async function main(args: string[]): Promise<number> {
  const [command = 'me', ...rest] = args
  const client = new DiscordClient()
  let result: unknown
  switch (command) {
    case 'me':
      result = await client.me()
      break
    case 'guilds':
      result = await client.guilds()
      break
    case 'channels':
      result = await client.channels(rest[0])
      break
    case 'messages':
      result = await client.messages(rest[0], rest[1] ? Number(rest[1]) : 10)
      break
    case 'post':
      result = await client.post(rest[0], rest[1])
      break
    case 'reply':
      result = await client.reply(rest[0], rest[1], rest[2])
      break
    case 'typing':
      result = await client.typing(rest[0])
      break
    case 'react':
      result = await client.react(rest[0], rest[1], rest[2])
      break
    case 'dm':
      result = await client.sendDm(rest[0], rest[1])
      break
    default:
      console.error(`unknown command: ${command}`)
      return 2
  }
  console.log(JSON.stringify(result, null, 2))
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
