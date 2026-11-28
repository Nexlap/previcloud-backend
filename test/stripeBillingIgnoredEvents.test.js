const { test } = require('node:test')
const assert = require('node:assert/strict')
const { processOneBillingEvent } = require('../server/utils/stripeBillingWorker')

test('verified customer.updated is recorded as terminal ignored without reconciliation', async () => {
  const calls = []
  const supabase = { rpc: async (name, args) => {
    calls.push([name, args])
    if (name === 'saas_billing_claim_test_event') return { data: [{
      event_id: 'evt_customer_updated', event_type: 'customer.updated', lease_token: 'lease-token',
    }], error: null }
    if (name === 'saas_billing_ignore_event') return { data: true, error: null }
    throw new Error(`unexpected RPC ${name}`)
  } }
  const provider = { retrieveEvent: async (id) => ({
    id, type: 'customer.updated', livemode: false, created: 123, data: { object: { id: 'cus_test' } },
  }) }
  assert.equal(await processOneBillingEvent({
    supabase, provider, prices: { base: 'price_base', ai: 'price_ai' }, testEventId: 'evt_customer_updated',
  }), 'ignored')
  assert.deepEqual(calls.map(([name]) => name), ['saas_billing_claim_test_event', 'saas_billing_ignore_event'])
  assert.equal(calls[1][1].p_reason, 'non_entitlement_event')
  assert.equal(calls[1][1].p_token, 'lease-token')
})

test('a live customer.updated is rejected and never marked ignored', async () => {
  const calls = []
  const supabase = { rpc: async (name, args) => {
    calls.push([name, args])
    if (name === 'saas_billing_claim_test_event') return { data: [{
      event_id: 'evt_live', event_type: 'customer.updated', lease_token: 'lease-token',
    }], error: null }
    if (name === 'saas_billing_mark_event_permanent') return { data: true, error: null }
    throw new Error(`unexpected RPC ${name}`)
  } }
  const provider = { retrieveEvent: async (id) => ({ id, type: 'customer.updated', livemode: true }) }
  assert.equal(await processOneBillingEvent({
    supabase, provider, prices: { base: 'price_base', ai: 'price_ai' }, testEventId: 'evt_live',
  }), 'failed_permanent')
  assert.deepEqual(calls.map(([name]) => name), ['saas_billing_claim_test_event', 'saas_billing_mark_event_permanent'])
  assert.equal(calls[1][1].p_error, 'unverified')
})

test('a second targeted run cannot claim an already terminal ignored event', async () => {
  const calls = []
  const supabase = { rpc: async (name, args) => {
    calls.push([name, args])
    return { data: [], error: null }
  } }
  const outcome = await processOneBillingEvent({
    supabase, provider: { retrieveEvent: async () => { throw new Error('must not retrieve') } },
    prices: { base: 'price_base', ai: 'price_ai' }, testEventId: 'evt_customer_updated',
  })
  assert.equal(outcome, 'idle')
  assert.deepEqual(calls.map(([name]) => name), ['saas_billing_claim_test_event'])
})
