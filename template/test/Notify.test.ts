import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import { authCsrf } from '../src/AuthContract.ts'
import { MessageViewSchema } from '../src/Model.ts'
import { handleFetch } from '../src/Worker.ts'
import { createTestHarness, seedStandardTopics, signInAsOwner } from './FakeEnv.ts'

const ORIGIN = 'https://tg.example.com'
const postNotify = (harness: ReturnType<typeof createTestHarness>, token: string, body: unknown) =>
  handleFetch(
    new Request(`${ORIGIN}/api/notify`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    harness.env,
    { transport: harness.transport },
  )
const CreatedTokenResp = Schema.Struct({ token: Schema.String, record: Schema.Struct({ id: Schema.String }) })
const NotifyResp = Schema.Struct({
  status: Schema.String,
  replayed: Schema.Boolean,
  telegramMessageId: Schema.NullOr(Schema.Number),
  messageId: Schema.NullOr(Schema.String),
})
const MessagesResp = Schema.Struct({ messages: Schema.Array(MessageViewSchema) })

describe('POST /api/notify scoped tokens, idempotency & meta_json bookmarks', () => {
  it('enforces topic scoping, dedupeKey replay/conflict, and archives meta_json + media', async () => {
    const harness = createTestHarness()
    await seedStandardTopics(harness.env.DB)
    const cookie = await signInAsOwner(harness)

    const createRes = await handleFetch(
      new Request(`${ORIGIN}/api/notify-tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [authCsrf.header]: authCsrf.value, origin: ORIGIN, cookie },
        body: JSON.stringify({ name: 'Billing Alerts', allowedTopics: ['payments'] }),
      }),
      harness.env,
    )
    expect(createRes.status).toBe(201)
    const { token, record } = Schema.decodeUnknownSync(CreatedTokenResp)(await createRes.json())

    const wrongTopic = await postNotify(harness, token, { dedupeKey: 'pay-1', topic: 'media', text: 'Nope' })
    expect(wrongTopic.status).toBe(403)

    const payload = {
      dedupeKey: 'order-1001',
      topic: 'payments',
      text: 'New order #ORD-1001 (139 EUR)',
      meta: { source: 'acme-app', orderRef: 'ORD-1001', url: 'https://app.example.com/admin' },
    }
    const first = await postNotify(harness, token, payload)
    expect(first.status).toBe(201)
    const firstBody = Schema.decodeUnknownSync(NotifyResp)(await first.json())
    expect(firstBody.replayed).toBe(false)
    expect(firstBody.telegramMessageId).toBe(501)

    const replay = await postNotify(harness, token, payload)
    expect(replay.status).toBe(200)
    const replayBody = Schema.decodeUnknownSync(NotifyResp)(await replay.json())
    expect(replayBody.replayed).toBe(true)
    expect(replayBody.telegramMessageId).toBe(501)

    const conflict = await postNotify(harness, token, { ...payload, text: 'Tampered payload' })
    expect(conflict.status).toBe(409)

    const listRes = await handleFetch(
      new Request(`${ORIGIN}/api/messages?topic=payments`, { headers: { cookie } }),
      harness.env,
    )
    const { messages } = Schema.decodeUnknownSync(MessagesResp)(await listRes.json())
    expect(messages).toHaveLength(1)
    expect(messages[0]?.meta['orderRef']).toBe('ORD-1001')

    const delRes = await handleFetch(
      new Request(`${ORIGIN}/api/notify-tokens/${record.id}`, {
        method: 'DELETE',
        headers: { [authCsrf.header]: authCsrf.value, origin: ORIGIN, cookie },
      }),
      harness.env,
    )
    expect(delRes.status).toBe(200)
    const afterRevoke = await postNotify(harness, token, {
      dedupeKey: 'after-revoke',
      topic: 'payments',
      text: 'Blocked',
    })
    expect(afterRevoke.status).toBe(401)
  })
})
