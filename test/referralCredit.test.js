const test = require('node:test')
const assert = require('node:assert/strict')
const { createProductionTestBilling } = require('../server/utils/stripeBillingProductionTest')
const { processOneBillingEvent } = require('../server/utils/stripeBillingWorker')

const account = '00000000-0000-4000-8000-000000000001'
const operation = '00000000-0000-4000-8000-000000000002'
const prices = { base: 'price_testBase', ai: 'price_testPro', base_annual: 'price_testBaseYear', ai_annual: 'price_testProYear' }

test('Test referral credit creates one capped one-off coupon and preserves the subscribed Price', async () => {
  const calls = []
  let couponArgs, checkoutArgs
  const db = { rpc: async (name, args) => {
    calls.push(name)
    if (name === 'billing_test_claim') return { data: { result: 'claimed', lease_token: 'lease', customer_id: null } }
    if (name === 'billing_test_reserve_referral_credit') { assert.equal(args.p_limit, 399); return { data: { result: 'reserved', amount_cents: 300 } } }
    if (name === 'billing_test_bind_customer' || name === 'billing_test_store_referral_credit_coupon' ||
        name === 'billing_test_save_checkout' || name === 'billing_test_save_referral_credit_checkout') return { data: true }
    throw new Error(`unexpected RPC ${name}`)
  } }
  const stripe = {
    prices: { retrieve: async (id) => ({ id, livemode: false, active: true, currency: 'eur', unit_amount: 399, recurring: { interval: 'month', interval_count: 1 } }) },
    customers: { create: async () => ({ id: 'cus_test1', livemode: false, metadata: { previcloud_account_id: account, pc_billing_mode: 'test' } }) },
    coupons: { create: async (args) => { couponArgs = args; return { id: 'coupon_credit', livemode: false, amount_off: args.amount_off, currency: args.currency, metadata: args.metadata } } },
    checkout: { sessions: { create: async (args) => { checkoutArgs = args; return { id: 'cs_test_credit', livemode: false, customer: 'cus_test1', url: 'https://checkout.stripe.com/cs_test_credit', expires_at: Math.floor(Date.now() / 1000) + 3600 } } } },
  }
  const billing = createProductionTestBilling({ stripe, supabase: db, returnOrigin: 'https://previcloud.it', portalConfigurationId: 'bpc_testFixture', prices })
  const result = await billing.checkout(account, 'base', 'monthly', operation, null, true)
  assert.match(result.url, /cs_test_credit$/)
  assert.equal(couponArgs.duration, 'once')
  assert.equal(couponArgs.amount_off, 300)
  assert.equal(couponArgs.currency, 'eur')
  assert.equal(couponArgs.metadata.pc_billing_mode, 'test')
  assert.deepEqual(checkoutArgs.line_items, [{ price: prices.base, quantity: 1 }])
  assert.deepEqual(checkoutArgs.discounts, [{ coupon: 'coupon_credit' }])
  assert.deepEqual(calls, ['billing_test_claim', 'billing_test_reserve_referral_credit', 'billing_test_bind_customer',
    'billing_test_store_referral_credit_coupon', 'billing_test_save_checkout', 'billing_test_save_referral_credit_checkout'])
})

test('referral credit and an admin promo cannot stack on a Stripe Checkout', async () => {
  const billing = createProductionTestBilling({ stripe: {}, supabase: { rpc: async () => { throw new Error('RPC must not run') } },
    returnOrigin: 'https://previcloud.it', portalConfigurationId: 'bpc_testFixture', prices })
  await assert.rejects(billing.checkout(account, 'base', 'monthly', operation, 'ADMIN20', true), /Invalid Test checkout request/)
})

test('verified Test dispute freezes referral credit without involving Stripe Connect', async () => {
  const calls = []
  const event = { id: 'evt_dispute', type: 'charge.dispute.created', livemode: false, created: 1800000000, data: { object: { id: 'dp_test' } } }
  const provider = {
    retrieveEvent: async () => event,
    retrieveDispute: async () => ({ id: 'dp_test', livemode: false, status: 'needs_response', charge: 'ch_test' }),
    retrieveCharge: async () => ({ id: 'ch_test', livemode: false, customer: 'cus_test', invoice: 'in_test' }),
    retrieveInvoice: async () => ({ id: 'in_test', livemode: false, customer: 'cus_test', status: 'paid', paid: true, paid_out_of_band: false, subscription: 'sub_test' }),
  }
  const supabase = { rpc: async (name, args) => {
    calls.push([name, args])
    if (name === 'billing_test_claim_event') return { data: [{ event_id: event.id, event_type: event.type, lease_token: 'lease', event_created: event.created }] }
    if (name === 'billing_test_record_verified_referral_dispute') return { data: 'applied' }
    throw new Error(`unexpected RPC ${name}`)
  } }
  assert.equal(await processOneBillingEvent({ supabase, provider, mode: 'test', productionTestIsolation: true }), 'applied')
  assert.equal(calls.at(-1)[0], 'billing_test_record_verified_referral_dispute')
  assert.equal(calls.at(-1)[1].p_outcome, 'open')
  assert.equal(calls.at(-1)[1].p_invoice, 'in_test')
})
