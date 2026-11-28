const { test } = require('node:test')
const assert = require('node:assert/strict')
const { retryOneBillingEvent } = require('../server/utils/stripeBillingWorker')

test('worker schedules a fenced retry after a provider failure', async () => {
  const calls = []
  const db = { rpc: async (name, args) => {
    calls.push([name, args])
    return name === 'saas_billing_claim_event'
      ? { data: [{ event_id: 'evt_fixture', lease_token: 'token' }], error: null }
      : { data: true, error: null }
  } }
  assert.equal(await retryOneBillingEvent(db, { retrieveEvent: async () => { throw new Error('synthetic error') } }), 'retry_scheduled')
  assert.equal(calls[1][1].p_error, 'provider_unavailable')
  assert.equal(calls[1][1].p_token, 'token')
})

test('worker fails closed for lost lease and retrieved events', async () => {
  const calls = []
  const db = { rpc: async (name, args) => {
    calls.push([name, args])
    return name === 'saas_billing_claim_event'
      ? { data: [{ event_id: 'evt_fixture', lease_token: 'token' }], error: null }
      : { data: false, error: null }
  } }
  await assert.rejects(() => retryOneBillingEvent(db, { retrieveEvent: async () => ({}) }), /lease lost/)
  assert.equal(calls[1][1].p_error, 'unverified')
})
