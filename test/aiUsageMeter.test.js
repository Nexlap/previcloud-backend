const { test } = require('node:test')
const assert = require('node:assert/strict')
const { beginAiRequest, finishAiRequest, estimateTokens, estimateTextCost, estimateAudioCost, makeRequestId, failureResponse } = require('../server/utils/aiUsageMeter')
const { decodificaAudio, parseMp4DurationSeconds, parseWebmDurationSeconds } = require('../server/utils/audioTranscription')
const { modelForFeature, transcriptionModel } = require('../server/utils/aiModelRouting')

const account = 'e65b6c66-4a80-4fc6-87a3-e0d03f9ee442'
const request = 'd90dc5d2-a93f-4f90-b65b-2ff8a15dbf94'

test('AI usage estimates use the configured official unit prices and safe text size estimate', () => {
  assert.equal(estimateTokens('abcdefgh'), 2)
  assert.equal(estimateTextCost('anthropic','claude-sonnet-4-6',4_000,1_000), 27_000)
  assert.equal(estimateTextCost('anthropic','claude-haiku-4-5',4_000,1_000), 9_000)
  assert.equal(estimateAudioCost('openai','whisper-1',60), 6_000)
  assert.equal(estimateAudioCost('openai','gpt-transcribe',60), 4_500)
})

test('economical model routing is recap-only and remains off unless explicitly enabled', () => {
  assert.equal(modelForFeature('quote_recap', {}), 'claude-sonnet-4-6')
  assert.equal(modelForFeature('quote_recap', { PC_AI_ROUTING_SIMPLE_MODEL: 'true' }), 'claude-haiku-4-5')
  assert.equal(modelForFeature('quote_chat', { PC_AI_ROUTING_SIMPLE_MODEL: 'true' }), 'claude-sonnet-4-6')
  assert.equal(modelForFeature('service_import', { PC_AI_ROUTING_SIMPLE_MODEL: 'true' }), 'claude-sonnet-4-6')
})

test('transcription keeps Whisper by default and allows the tested replacement by explicit configuration', () => {
  assert.equal(transcriptionModel({}), 'whisper-1')
  assert.equal(transcriptionModel({ PC_AI_TRANSCRIPTION_MODEL: 'gpt-transcribe' }), 'gpt-transcribe')
  assert.equal(transcriptionModel({ PC_AI_TRANSCRIPTION_MODEL: 'untrusted-model' }), 'whisper-1')
})

test('AI reservation is skipped until metering is enabled and does not touch the database', async () => {
  const reservation = await beginAiRequest({ accountId: account, feature: 'quote_chat', provider: 'anthropic', model: 'claude-sonnet-4-6', env: { PC_AI_METERING_ENABLED: 'false' }, db: { rpc() { throw new Error('unexpected DB access') } } })
  assert.equal(reservation.enabled, false)
  assert.equal(reservation.allowed, true)
  assert.match(reservation.requestId, /^[0-9a-f-]{36}$/)
})

test('AI reservation calls the protected RPC, preserves caller idempotency ID, and finalizes once', async () => {
  const calls = []
  const db = { async rpc(name, args) { calls.push([name,args]); return { data: name === 'saas_ai_reserve' ? [{ result: 'reserved' }] : true, error: null } } }
  const reservation = await beginAiRequest({ accountId: account, requestId: request, feature: 'quote_chat', provider: 'anthropic', model: 'claude-sonnet-4-6', inputTokens: 10, outputTokens: 20, db, env: { PC_AI_METERING_ENABLED: 'true' } })
  assert.equal(reservation.allowed, true)
  assert.equal(reservation.requestId, request)
  await finishAiRequest(reservation, { state: 'succeeded', inputTokens: 8, outputTokens: 4, actualCostUsdMicros: 72, db })
  assert.equal(calls.length, 2)
  assert.equal(calls[0][0], 'saas_ai_reserve')
  assert.equal(calls[0][1].p_account, account)
  assert.equal(calls[0][1].p_request, request)
  assert.equal(calls[1][0], 'saas_ai_finalize')
  assert.equal(calls[1][1].p_input, 8)
})

test('AI reservation converts rate limits and refuses a missing ledger RPC', async () => {
  const blocked = await beginAiRequest({ accountId: account, feature: 'quote_chat', provider: 'anthropic', model: 'claude-sonnet-4-6', db: { async rpc() { return { data: [{ result: 'rate_limited' }], error: null } } }, env: { PC_AI_METERING_ENABLED: 'true' } })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.status, 429)
  assert.equal(blocked.body.code, 'AI_RATE_LIMITED')
  const fallback = failureResponse('unknown_status')
  assert.equal(fallback.status, 503)
  assert.equal(fallback.body.code, 'AI_USAGE_UNAVAILABLE')
  await assert.rejects(beginAiRequest({ accountId: account, feature: 'quote_chat', provider: 'anthropic', model: 'claude-sonnet-4-6', db: { async rpc() { return { data: null, error: new Error('db') } } }, env: { PC_AI_METERING_ENABLED: 'true' } }), /reservation unavailable/)
})

test('idempotency keys must be UUIDs; invalid values are replaced with a generated UUID', () => {
  assert.equal(makeRequestId(request), request)
  assert.match(makeRequestId('secret-or-arbitrary-input'), /^[0-9a-f-]{36}$/)
})

test('audio duration parser handles M4A and WebM durations and rejects unbounded data', () => {
  const mp4 = Buffer.alloc(40)
  mp4.write('ftyp',0,'ascii'); mp4.write('mvhd',4,'ascii'); mp4[8]=0; mp4.writeUInt32BE(1000,20); mp4.writeUInt32BE(25000,24)
  assert.equal(parseMp4DurationSeconds(mp4),25)
  const webm=Buffer.alloc(16); webm.set([0x1a,0x45,0xdf,0xa3,0x44,0x89,0x88],0); webm.writeDoubleBE(30000,7)
  assert.equal(parseWebmDurationSeconds(webm),30)
  const valid = Buffer.concat([mp4,Buffer.alloc(32)])
  const parsed=decodificaAudio(valid.toString('base64'))
  assert.equal(parsed.durationSeconds,25)
  assert.equal(parsed.extension,'m4a')
  assert.throws(()=>decodificaAudio('not valid base64'),/Invalid audio payload/)
})
