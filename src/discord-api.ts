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

  editMessage(channelId: string, messageId: string, content: string): Promise<any> {
    const channel = requireSnowflake(channelId, 'channel id')
    const message = requireSnowflake(messageId, 'message id')
    return this.request('PATCH', `/channels/${channel}/messages/${message}`, {
      content: requireContent(content),
      allowed_mentions: { parse: [] },
    })
  }

  deleteMessage(channelId: string, messageId: string): Promise<any> {
    const channel = requireSnowflake(channelId, 'channel id')
    const message = requireSnowflake(messageId, 'message id')
    return this.request('DELETE', `/channels/${channel}/messages/${message}`)
  }

  pinMessage(channelId: string, messageId: string): Promise<any> {
    const channel = requireSnowflake(channelId, 'channel id')
    const message = requireSnowflake(messageId, 'message id')
    return this.request('PUT', `/channels/${channel}/pins/${message}`)
  }

  unpinMessage(channelId: string, messageId: string): Promise<any> {
    const channel = requireSnowflake(channelId, 'channel id')
    const message = requireSnowflake(messageId, 'message id')
    return this.request('DELETE', `/channels/${channel}/pins/${message}`)
  }

  createThread(channelId: string, messageId: string, name: string): Promise<any> {
    const channel = requireSnowflake(channelId, 'channel id')
    const message = requireSnowflake(messageId, 'message id')
    if (!name.trim() || name.length > 100) {
      throw new Error('thread name must be between 1 and 100 characters')
    }
    return this.request('POST', `/channels/${channel}/messages/${message}/threads`, {
      name: name.trim(),
      auto_archive_duration: 1440,
    })
  }

  timeoutMember(
    guildId: string,
    userId: string,
    minutes: number,
    reason?: string,
  ): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const user = requireSnowflake(userId, 'user id')
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 40320) {
      throw new Error('timeout minutes must be between 0 and 40320')
    }
    return this.request('PATCH', `/guilds/${guild}/members/${user}`, {
      communication_disabled_until:
        minutes === 0 ? null : new Date(Date.now() + minutes * 60_000).toISOString(),
      ...(reason ? { reason } : {}),
    })
  }

  kickMember(guildId: string, userId: string): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const user = requireSnowflake(userId, 'user id')
    return this.request('DELETE', `/guilds/${guild}/members/${user}`)
  }

  banMember(guildId: string, userId: string, reason?: string): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const user = requireSnowflake(userId, 'user id')
    return this.request('PUT', `/guilds/${guild}/bans/${user}`, {
      delete_message_seconds: 0,
      ...(reason ? { reason } : {}),
    })
  }

  auditLog(guildId: string, limit = 10): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    return this.request('GET', `/guilds/${guild}/audit-logs`, undefined, {
      limit: Math.max(1, Math.min(limit, 100)),
    })
  }

  postTts(channelId: string, content: string): Promise<any> {
    return this.request(
      'POST',
      `/channels/${requireSnowflake(channelId, 'channel id')}/messages`,
      {
        content: requireContent(content),
        tts: true,
        allowed_mentions: { parse: [] },
      },
    )
  }

  createChannel(
    guildId: string,
    name: string,
    type = 0,
    parentId?: string,
    topic?: string,
  ): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    if (!name.trim() || name.length > 100) {
      throw new Error('channel name must be between 1 and 100 characters')
    }
    return this.request('POST', `/guilds/${guild}/channels`, {
      name: name.trim(),
      type,
      ...(parentId ? { parent_id: requireSnowflake(parentId, 'parent id') } : {}),
      ...(topic ? { topic } : {}),
    })
  }

  editChannel(
    channelId: string,
    changes: { name?: string; topic?: string; parentId?: string; position?: number },
  ): Promise<any> {
    const channel = requireSnowflake(channelId, 'channel id')
    return this.request('PATCH', `/channels/${channel}`, {
      ...(changes.name ? { name: changes.name } : {}),
      ...(changes.topic !== undefined ? { topic: changes.topic } : {}),
      ...(changes.parentId
        ? { parent_id: requireSnowflake(changes.parentId, 'parent id') }
        : {}),
      ...(changes.position !== undefined ? { position: changes.position } : {}),
    })
  }

  deleteChannel(channelId: string): Promise<any> {
    return this.request(
      'DELETE',
      `/channels/${requireSnowflake(channelId, 'channel id')}`,
    )
  }

  editGuild(
    guildId: string,
    changes: { name?: string; description?: string },
  ): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    return this.request('PATCH', `/guilds/${guild}`, {
      ...(changes.name ? { name: changes.name } : {}),
      ...(changes.description !== undefined
        ? { description: changes.description }
        : {}),
    })
  }

  setNickname(guildId: string, userId: string, nickname: string): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const user = requireSnowflake(userId, 'user id')
    if (nickname.length > 32) {
      throw new Error('nickname must be at most 32 characters')
    }
    return this.request('PATCH', `/guilds/${guild}/members/${user}`, {
      nick: nickname || null,
    })
  }

  roles(guildId: string): Promise<any> {
    return this.request(
      'GET',
      `/guilds/${requireSnowflake(guildId, 'guild id')}/roles`,
    )
  }

  createRole(guildId: string, name: string, permissions = '0'): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    if (!name.trim() || name.length > 100) {
      throw new Error('role name must be between 1 and 100 characters')
    }
    if (!/^[0-9]+$/.test(permissions)) {
      throw new Error('role permissions must be a decimal integer string')
    }
    return this.request('POST', `/guilds/${guild}/roles`, {
      name: name.trim(),
      permissions,
      mentionable: false,
    })
  }

  editRole(
    guildId: string,
    roleId: string,
    changes: { name?: string; permissions?: string; mentionable?: boolean },
  ): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const role = requireSnowflake(roleId, 'role id')
    if (changes.permissions && !/^[0-9]+$/.test(changes.permissions)) {
      throw new Error('role permissions must be a decimal integer string')
    }
    return this.request('PATCH', `/guilds/${guild}/roles/${role}`, {
      ...(changes.name ? { name: changes.name } : {}),
      ...(changes.permissions ? { permissions: changes.permissions } : {}),
      ...(changes.mentionable !== undefined
        ? { mentionable: changes.mentionable }
        : {}),
    })
  }

  deleteRole(guildId: string, roleId: string): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const role = requireSnowflake(roleId, 'role id')
    return this.request('DELETE', `/guilds/${guild}/roles/${role}`)
  }

  addMemberRole(guildId: string, userId: string, roleId: string): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const user = requireSnowflake(userId, 'user id')
    const role = requireSnowflake(roleId, 'role id')
    return this.request('PUT', `/guilds/${guild}/members/${user}/roles/${role}`)
  }

  removeMemberRole(guildId: string, userId: string, roleId: string): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const user = requireSnowflake(userId, 'user id')
    const role = requireSnowflake(roleId, 'role id')
    return this.request('DELETE', `/guilds/${guild}/members/${user}/roles/${role}`)
  }

  setVoiceState(
    guildId: string,
    userId: string,
    changes: { mute?: boolean; deaf?: boolean; channelId?: string | null },
  ): Promise<any> {
    const guild = requireSnowflake(guildId, 'guild id')
    const user = requireSnowflake(userId, 'user id')
    return this.request('PATCH', `/guilds/${guild}/members/${user}`, {
      ...(changes.mute !== undefined ? { mute: changes.mute } : {}),
      ...(changes.deaf !== undefined ? { deaf: changes.deaf } : {}),
      ...(changes.channelId !== undefined
        ? {
            channel_id: changes.channelId
              ? requireSnowflake(changes.channelId, 'channel id')
              : null,
          }
        : {}),
    })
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
    case 'edit':
      result = await client.editMessage(rest[0], rest[1], rest[2])
      break
    case 'delete':
      result = await client.deleteMessage(rest[0], rest[1])
      break
    case 'pin':
      result = await client.pinMessage(rest[0], rest[1])
      break
    case 'unpin':
      result = await client.unpinMessage(rest[0], rest[1])
      break
    case 'thread':
      result = await client.createThread(rest[0], rest[1], rest[2])
      break
    case 'timeout':
      result = await client.timeoutMember(rest[0], rest[1], Number(rest[2]), rest[3])
      break
    case 'kick':
      result = await client.kickMember(rest[0], rest[1])
      break
    case 'ban':
      result = await client.banMember(rest[0], rest[1], rest[2])
      break
    case 'audit':
      result = await client.auditLog(rest[0], rest[1] ? Number(rest[1]) : 10)
      break
    case 'post-tts':
      result = await client.postTts(rest[0], rest[1])
      break
    case 'create-channel':
      result = await client.createChannel(
        rest[0],
        rest[1],
        rest[2] ? Number(rest[2]) : 0,
        rest[3],
        rest[4],
      )
      break
    case 'rename-channel':
      result = await client.editChannel(rest[0], { name: rest[1] })
      break
    case 'channel-topic':
      result = await client.editChannel(rest[0], { topic: rest[1] ?? '' })
      break
    case 'delete-channel':
      result = await client.deleteChannel(rest[0])
      break
    case 'rename-guild':
      result = await client.editGuild(rest[0], { name: rest[1] })
      break
    case 'guild-description':
      result = await client.editGuild(rest[0], { description: rest[1] ?? '' })
      break
    case 'nickname':
      result = await client.setNickname(rest[0], rest[1], rest[2] ?? '')
      break
    case 'roles':
      result = await client.roles(rest[0])
      break
    case 'create-role':
      result = await client.createRole(rest[0], rest[1], rest[2] ?? '0')
      break
    case 'rename-role':
      result = await client.editRole(rest[0], rest[1], { name: rest[2] })
      break
    case 'role-permissions':
      result = await client.editRole(rest[0], rest[1], { permissions: rest[2] })
      break
    case 'delete-role':
      result = await client.deleteRole(rest[0], rest[1])
      break
    case 'add-role':
      result = await client.addMemberRole(rest[0], rest[1], rest[2])
      break
    case 'remove-role':
      result = await client.removeMemberRole(rest[0], rest[1], rest[2])
      break
    case 'voice-mute':
      result = await client.setVoiceState(rest[0], rest[1], {
        mute: rest[2] === 'true',
      })
      break
    case 'voice-deafen':
      result = await client.setVoiceState(rest[0], rest[1], {
        deaf: rest[2] === 'true',
      })
      break
    case 'voice-move':
      result = await client.setVoiceState(rest[0], rest[1], {
        channelId: rest[2] === 'null' ? null : rest[2],
      })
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
