const { test } = require('node:test')
const assert = require('node:assert/strict')
const { processOneBillingEvent } = require('../server/utils/stripeBillingWorker')

test('worker retrieves event and provider snapshot before applying the lease-protected RPC', async () => {
  const calls = []
  const sub = { id: 'sub_fixture', customer: 'cus_fixture', livemode: false, status: 'active',
    latest_invoice: 'in_fixture', items: { data: [{ quantity: 1, current_period_start: 100, current_period_end: 200,
      price: { id: 'price_base', livemode: false, currency: 'eur', unit_amount: 399,
        recurring: { interval: 'month', interval_count: 1 } } }] } }
  const provider = {
    retrieveEvent: async () => ({ id: 'evt_fixture', type: 'invoice.paid', livemode: false, created: 150,
      data: { object: { parent: { subscription_details: { subscription: 'sub_fixture' } } } } }),
    retrieveSubscription: async () => sub,
    retrieveInvoice: async () => ({ livemode: false, customer: 'cus_fixture', paid: true, paid_out_of_band: false, status: 'paid',
      parent: { subscription_details: { subscription: 'sub_fixture' } } }),
  }
  const db = { rpc: async (name, args) => {
    calls.push([name, args])
    if (name === 'saas_billing_claim_event') return { data: [{ event_id: 'evt_fixture', event_type: 'invoice.paid', lease_token: 'token' }] }
    if (name === 'billing_test_begin_reconcile') return { data: 1 }
    if (name === 'billing_test_account_for_customer') return { data: 'account' }
    if (name === 'billing_test_apply_reconcile') return { data: 'applied' }
    throw new Error('unexpected RPC')
  } }
  assert.equal(await processOneBillingEvent({ supabase: db, provider, prices: { base: 'price_base', ai: 'price_ai' } }), 'applied')
  assert.equal(calls.at(-1)[1].p_token, 'token')
  assert.equal(calls.at(-1)[1].p_payment, 'paid')
  assert.equal(calls.at(-1)[1].p_event_created, new Date(150000).toISOString())
})
