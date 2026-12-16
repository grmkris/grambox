import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import { MessageViewSchema } from '../src/Model.ts'
import { handleFetch } from '../src/Worker.ts'
import { createTestHarness, signInAsOwner } from './FakeEnv.ts'

const ORIGIN = 'https://tg.example.com'
const MessagesResp = Schema.Struct({ messages: Schema.Array(MessageViewSchema) })

const postWebhook = (harness: ReturnType<typeof createTestHarness>, payload: unknown, secret?: string) =>
  handleFetch(
    new Request(`${ORIGIN}/webhook/telegram`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': secret ?? harness.env.TELEGRAM_WEBHOOK_SECRET,
      },
      body: JSON.stringify(payload),
    }),
    harness.env,
    { transport: harness.transport },
  )

describe('Webhook ingest, R2 media mirror, Range streaming & FTS5 search', () => {
  it('rejects missing or invalid webhook secret tokens', async () => {
    const harness = createTestHarness()
    const bad = await postWebhook(harness, { update_id: 1 }, 'wrong-secret')
    expect(bad.status).toBe(401)
  })

  it('archives topic creation, voice notes into R2 with file_unique_id dedupe, and supports Range playback', async () => {
    const harness = createTestHarness()
    const voiceBytes = new TextEncoder().encode('OggS-fake-opus-voice-clip-0123456789')
    harness.telegram.files.set('file_voice_1', { path: 'voice/clip1.ogg', bytes: voiceBytes })
    harness.telegram.files.set('file_voice_dup', { path: 'voice/clip_dup.ogg', bytes: voiceBytes })

    const createdTopic = await postWebhook(harness, {
      update_id: 10,
      message: {
        message_id: 10,
        message_thread_id: 5,
        date: 1_765_000_000,
        chat: { id: -1005550001, title: 'Team HQ', is_forum: true },
        from: { id: 101, first_name: 'Alex' },
        forum_topic_created: { name: 'Media' },
      },
    })
    expect(createdTopic.status).toBe(200)

    const voiceRes = await postWebhook(harness, {
      update_id: 11,
      message: {
        message_id: 11,
        message_thread_id: 5,
        date: 1_765_000_010,
        chat: { id: -1005550001, title: 'Team HQ', is_forum: true },
        from: { id: 102, first_name: 'Sam' },
        caption: 'Naročilo video feedback čšž',
        voice: {
          file_id: 'file_voice_1',
          file_unique_id: 'uniq_voice_abc',
          file_size: voiceBytes.byteLength,
          duration: 9,
          mime_type: 'audio/ogg',
        },
      },
    })
    expect(voiceRes.status).toBe(200)

    // Duplicate file_unique_id reuses the R2 blob without calling getFile/download again
    const callsBeforeDup = harness.telegram.calls.length
    await postWebhook(harness, {
      update_id: 12,
      message: {
        message_id: 12,
        message_thread_id: 5,
        date: 1_765_000_020,
        chat: { id: -1005550001, title: 'Team HQ', is_forum: true },
        from: { id: 102, first_name: 'Sam' },
        voice: {
          file_id: 'file_voice_dup',
          file_unique_id: 'uniq_voice_abc',
          file_size: voiceBytes.byteLength,
          duration: 9,
          mime_type: 'audio/ogg',
        },
      },
    })
    expect(harness.telegram.calls.length).toBe(callsBeforeDup)
    expect(harness.r2Store.size).toBe(1)

    // Unauthorized user & unauthorized chat are silently ignored
    const stranger = await postWebhook(harness, {
      update_id: 13,
      message: {
        message_id: 13,
        message_thread_id: 5,
        date: 1_765_000_030,
        chat: { id: -1005550001, title: 'Team HQ', is_forum: true },
        from: { id: 999999, first_name: 'Stranger' },
        text: 'Should be dropped',
      },
    })
    expect(await stranger.json()).toEqual({ ok: true, accepted: false })

    // Verify FTS5 diacritic-insensitive search and HTTP Range streaming
    const cookie = await signInAsOwner(harness)
    const searchRes = await handleFetch(
      new Request(`${ORIGIN}/api/messages?q=${encodeURIComponent('topic:media from:sam narocilo')}`, {
        headers: { cookie },
      }),
      harness.env,
    )
    expect(searchRes.status).toBe(200)
    const { messages } = Schema.decodeUnknownSync(MessagesResp)(await searchRes.json())
    expect(messages).toHaveLength(1)
    expect(messages[0]?.attachments[0]?.mirrorStatus).toBe('ready')

    const attUrl = messages[0]?.attachments[0]?.url ?? ''
    const rangeRes = await handleFetch(
      new Request(`${ORIGIN}${attUrl}`, { headers: { cookie, range: 'bytes=0-3' } }),
      harness.env,
    )
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-3/${voiceBytes.byteLength}`)
    expect(await rangeRes.text()).toBe('OggS')
  })

  it('marks attachments exceeding MAX_MIRROR_BYTES as too_large without downloading', async () => {
    const harness = createTestHarness({ MAX_MIRROR_BYTES: '1024' })
    await postWebhook(harness, {
      update_id: 20,
      message: {
        message_id: 20,
        date: 1_765_000_100,
        chat: { id: -1005550001, title: 'Team HQ', is_forum: true },
        from: { id: 101, first_name: 'Alex' },
        video: {
          file_id: 'big_vid_1',
          file_unique_id: 'uniq_big_vid_1',
          file_size: 25_000_000,
          mime_type: 'video/mp4',
        },
      },
    })
    expect(harness.telegram.calls).toHaveLength(0)
    const cookie = await signInAsOwner(harness)
    const res = await handleFetch(new Request(`${ORIGIN}/api/messages`, { headers: { cookie } }), harness.env)
    const { messages } = Schema.decodeUnknownSync(MessagesResp)(await res.json())
    expect(messages[0]?.attachments[0]?.mirrorStatus).toBe('too_large')
  })
})
