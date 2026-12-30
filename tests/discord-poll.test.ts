import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DiscordClient,
  DiscordRateLimitError,
} from '../src/discord-api'
import { parseConfig, Poller, type Channel } from '../src/discord-poll'

const config = parseConfig({
  bot_user_id: '100000000000000001',
  guild_ids: ['200000000000000001'],
  owner_user_ids: ['300000000000000001'],
  trigger_channel_ids: ['400000000000000001'],
  excluded_channel_ids: ['400000000000000002'],
  trigger_words: ['Muse'],
})

function message(id: string, content: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    type: 0,
    content,
    author: { id: '500000000000000001', username: 'alice', bot: false },
    mentions: [],
    ...overrides,
  }
}

class FakeClient {
  calls: unknown[][] = []

  constructor(
    private readonly channelList: any[],
    private readonly messageMap: Record<string, any[] | Error>,
  ) {}

  async channels() {
    return this.channelList
  }

  async messages(channelId: string, limit = 10, after?: string) {
    this.calls.push([channelId, limit, after])
    const value = this.messageMap[channelId]
    if (value instanceof Error) throw value
    if (!after) return value.slice(-limit)
    return value
      .filter((item) => BigInt(item.id) > BigInt(after))
      .slice(0, limit)
  }
}

const general: Channel = {
  id: '400000000000000009',
  name: 'general',
  guildId: '200000000000000001',
  dm: false,
}

describe('classify', () => {
  const poller = new Poller(new FakeClient([], {}), config, '/tmp')

  test('detects bot mentions and trigger words', () => {
    const item = message('600000000000000001', 'hello Muse', {
      mentions: [{ id: '100000000000000001' }],
    })
    expect(poller.classify(item, general)).toEqual(['bot_mention', 'trigger_word'])
  })

  test('classifies owner mentions separately', () => {
    const item = message('600000000000000001', 'please check this', {
      mentions: [{ id: '300000000000000001' }],
    })
    expect(poller.classify(item, general)).toEqual(['owner_mention'])
  })

  test('ignores bots and excluded trigger words', () => {
    const quiet = { ...general, id: '400000000000000002', name: 'quiet' }
    expect(poller.classify(message('600000000000000001', 'Muse'), quiet)).toEqual([])
    const botMessage = message('600000000000000002', 'Muse', {
      author: { id: '500000000000000002', username: 'bot', bot: true },
    })
    expect(poller.classify(botMessage, general)).toEqual([])
  })
})

describe('poller', () => {
  test('a channel error does not block other channels', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'muse-discord-'))
    await writeFile(
      join(stateDir, 'state.json'),
      JSON.stringify({
        last_seen: {
          '400000000000000001': '600000000000000001',
          '400000000000000002': '600000000000000001',
        },
      }),
    )
    const client = new FakeClient(
      [
        { id: '400000000000000001', name: 'chat', type: 0 },
        { id: '400000000000000002', name: 'locked', type: 0 },
      ],
      {
        '400000000000000001': [message('600000000000000002', 'hello')],
        '400000000000000002': new DiscordRateLimitError({}, 2.5),
      },
    )
    const result = await new Poller(client, config, stateDir, 100).run()
    expect(result.triggers).toHaveLength(1)
    expect(result.triggers[0].reasons).toEqual(['trigger_channel'])
    expect(result.errors[0].retry_after).toBe(2.5)
    const state = JSON.parse(await readFile(join(stateDir, 'state.json'), 'utf8'))
    expect(state.backoff_until).toBe(102.5)
  })

  test('paginates through a large backlog', async () => {
    const channelId = '400000000000000001'
    const items = Array.from({ length: 150 }, (_, index) =>
      message(String(600000000000000000n + BigInt(index + 1)), 'hello'),
    )
    const stateDir = await mkdtemp(join(tmpdir(), 'muse-discord-'))
    await writeFile(
      join(stateDir, 'state.json'),
      JSON.stringify({ last_seen: { [channelId]: '600000000000000000' } }),
    )
    const client = new FakeClient(
      [{ id: channelId, name: 'chat', type: 0 }],
      { [channelId]: items },
    )
    const result = await new Poller(client, config, stateDir).run()
    expect(result.triggers).toHaveLength(150)
    expect(client.calls).toHaveLength(2)
  })
})

describe('client', () => {
  test('exposes retry_after on rate limits', async () => {
    const client = new DiscordClient({
      transport: async () => ({ status: 429, data: { retry_after: 1.25 } }),
    })
    await expect(client.me()).rejects.toMatchObject({ retryAfter: 1.25 })
  })

  test('disables implicit mentions when posting', async () => {
    let body: any
    const client = new DiscordClient({
      transport: async (request) => {
        body = await request.json()
        return { status: 200, data: { id: '600000000000000001' } }
      },
    })
    await client.post('400000000000000001', 'hello @everyone')
    expect(body.allowed_mentions).toEqual({ parse: [] })
  })

  test('builds moderation requests without deleting message history', async () => {
    const requests: Request[] = []
    const client = new DiscordClient({
      transport: async (request) => {
        requests.push(request)
        return { status: 204, data: {} }
      },
    })
    await client.pinMessage('400000000000000001', '600000000000000001')
    await client.banMember('200000000000000001', '500000000000000001', 'spam')
    expect(requests[0].method).toBe('PUT')
    expect(new URL(requests[0].url).pathname).toContain('/pins/')
    expect(await requests[1].json()).toEqual({
      delete_message_seconds: 0,
      reason: 'spam',
    })
  })

  test('builds channel role and voice management requests', async () => {
    const requests: Request[] = []
    const client = new DiscordClient({
      transport: async (request) => {
        requests.push(request)
        return { status: 200, data: {} }
      },
    })
    await client.createChannel('200000000000000001', 'announcements', 5)
    await client.addMemberRole(
      '200000000000000001',
      '500000000000000001',
      '700000000000000001',
    )
    await client.setVoiceState('200000000000000001', '500000000000000001', {
      mute: true,
      channelId: null,
    })
    expect(await requests[0].json()).toEqual({ name: 'announcements', type: 5 })
    expect(requests[1].method).toBe('PUT')
    expect(await requests[2].json()).toEqual({ mute: true, channel_id: null })
  })
})
