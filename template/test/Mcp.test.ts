import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import { handleFetch } from '../src/Worker.ts'
import { acquireOAuthToken, createTestHarness, seedStandardTopics, signInAsOwner } from './FakeEnv.ts'

const ORIGIN = 'https://tg.example.com'

const McpCallResp = Schema.Struct({
  result: Schema.Struct({
    isError: Schema.Boolean,
    content: Schema.Array(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal('text'), text: Schema.String }),
        Schema.Struct({ type: Schema.Literal('image'), data: Schema.String, mimeType: Schema.String }),
        Schema.Struct({ type: Schema.Literal('audio'), data: Schema.String, mimeType: Schema.String }),
      ]),
    ),
  }),
})

const callMcp = async (
  harness: ReturnType<typeof createTestHarness>,
  token: string,
  name: string,
  args: Record<string, unknown>,
) => {
  const res = await handleFetch(
    new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
    harness.env,
    { transport: harness.transport },
  )
  expect(res.status).toBe(200)
  return Schema.decodeUnknownSync(McpCallResp)(await res.json()).result
}

describe('OAuth 2.1 /mcp server with per-scope and per-topic isolation', () => {
  it('enforces topic scoping, returns native audio block for voice notes, and gates tg:admin', async () => {
    const harness = createTestHarness()
    await seedStandardTopics(harness.env.DB)
    const audioBytes = new TextEncoder().encode('OggS-sample-voice-note')
    harness.telegram.files.set('voice_mcp_1', { path: 'voice/sample.ogg', bytes: audioBytes })

    // Ingest one message in #payments and one voice note in #media
    for (const msg of [
      {
        message_id: 100,
        message_thread_id: 3,
        date: 1_765_000_000,
        chat: { id: -1005550001, title: 'Team HQ', is_forum: true },
        from: { id: 101, first_name: 'Alex' },
        text: 'Confidential bank statement',
      },
      {
        message_id: 101,
        message_thread_id: 5,
        date: 1_765_000_010,
        chat: { id: -1005550001, title: 'Team HQ', is_forum: true },
        from: { id: 102, first_name: 'Sam' },
        caption: 'Check this reel cut',
        voice: {
          file_id: 'voice_mcp_1',
          file_unique_id: 'u_voice_mcp_1',
          file_size: audioBytes.byteLength,
          mime_type: 'audio/ogg',
        },
      },
    ]) {
      await handleFetch(
        new Request(`${ORIGIN}/webhook/telegram`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-telegram-bot-api-secret-token': harness.env.TELEGRAM_WEBHOOK_SECRET,
          },
          body: JSON.stringify({ update_id: msg.message_id, message: msg }),
        }),
        harness.env,
        { transport: harness.transport },
      )
    }

    const cookie = await signInAsOwner(harness)
    // Grant ONLY tg:read + tg:post restricted strictly to #media
    const mediaToken = await acquireOAuthToken(harness, cookie, {
      scopes: ['tg:read', 'tg:post'],
      allowedTopics: ['media'],
    })

    // #payments is completely invisible to this agent
    const topicsRes = await callMcp(harness, mediaToken, 'tg_list_topics', {})
    expect(topicsRes.isError).toBe(false)
    const topicsText = topicsRes.content[0]?.type === 'text' ? topicsRes.content[0].text : ''
    expect(topicsText).toContain('"slug": "media"')
    expect(topicsText).not.toContain('"slug": "payments"')

    const forbiddenRead = await callMcp(harness, mediaToken, 'tg_read_messages', { topic: 'payments' })
    expect(forbiddenRead.isError).toBe(true)

    // Reading #media returns the message + attachment ID
    const mediaRead = await callMcp(harness, mediaToken, 'tg_read_messages', { topic: 'media' })
    expect(mediaRead.isError).toBe(false)
    const mediaText = mediaRead.content[0]?.type === 'text' ? mediaRead.content[0].text : ''
    const attId = /"(att_[^"]+)"/u.exec(mediaText)?.[1] ?? ''
    expect(attId).not.toBe('')

    // tg_get_attachment returns native MCP audio content block
    const attRes = await callMcp(harness, mediaToken, 'tg_get_attachment', { attachmentId: attId })
    expect(attRes.isError).toBe(false)
    expect(attRes.content.some((b) => b.type === 'audio' && b.mimeType === 'audio/ogg')).toBe(true)

    // tg_post_message works in #media, refuses #payments
    const okPost = await callMcp(harness, mediaToken, 'tg_post_message', {
      operationId: 'mcp-post-1',
      topic: 'media',
      text: 'Updated cut ready',
    })
    expect(okPost.isError).toBe(false)

    const badPost = await callMcp(harness, mediaToken, 'tg_post_message', {
      operationId: 'mcp-post-2',
      topic: 'payments',
      text: 'Should be blocked',
    })
    expect(badPost.isError).toBe(true)

    // tg_setup_topic requires tg:admin
    const noAdmin = await callMcp(harness, mediaToken, 'tg_setup_topic', { action: 'create', name: 'Secret' })
    expect(noAdmin.isError).toBe(true)
  })
})
