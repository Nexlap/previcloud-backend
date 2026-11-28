const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createBillingCheckout } = require('../server/utils/stripeBillingCheckout')

test('checkout and portal bind the authenticated account through the store', async () => {
  const calls = []
  const stripe = {
    prices: { retrieve: async () => ({ livemode: false, active: true, currency: 'eur', unit_amount: 399, recurring: { interval: 'month', interval_count: 1 } }) },
    customers: {
      create: async (body, options) => { calls.push([body, options]); return { id: 'cus_fixture', livemode: false, metadata: body.metadata } },
      retrieve: async (id) => ({ id, livemode: false, metadata: { previcloud_account_id: 'verified-account' } }),
    },
    checkout: { sessions: { create: async (body, options) => { calls.push([body, options]); return { id: 'cs_fixture', url: 'https://example.test/checkout', livemode: false } } } },
    billingPortal: { sessions: { create: async (body) => { calls.push([body]); return { url: 'https://example.test/portal' } } } },
  }
  const store = {
    withCheckoutLock: async (account, operation, plan, fn) => {
      assert.equal(account, 'verified-account')
      assert.equal(plan, 'base')
      return fn({ customerKey: 'customer-fixture', checkoutKey: operation })
    },
    bindCustomer: async (account, _operation, _token, customer) => { assert.equal(account, 'verified-account'); assert.equal(customer, 'cus_fixture') },
    saveCheckout: async (account) => assert.equal(account, 'verified-account'),
    customerForAccount: async (account) => account === 'verified-account' ? 'cus_fixture' : null,
  }
  const billing = createBillingCheckout({ stripe, store, prices: { base: 'price_base', ai: 'price_ai' }, returnOrigin: 'http://127.0.0.1:3000' })
  const operation = '48d2e91b-6af6-41a7-8764-c2002400111a'
  assert.equal((await billing.checkout('verified-account', 'base', operation)).url, 'https://example.test/checkout')
  assert.equal((await billing.portal('verified-account')).url, 'https://example.test/portal')
  await assert.rejects(() => billing.portal('other-account'))
  await assert.rejects(() => billing.checkout('verified-account', 'unknown', operation))
  assert.equal(calls[1][0].line_items[0].price, 'price_base')
})

test('checkout rejects live price and remote return origin', async () => {
  const prices = { base: 'price_base', ai: 'price_ai' }
  assert.throws(() => createBillingCheckout({ stripe: {}, store: {}, prices, returnOrigin: 'https://example.com' }))
  const stripe = { prices: { retrieve: async () => ({ livemode: true }) } }
  const billing = createBillingCheckout({ stripe, store: {}, prices, returnOrigin: 'http://localhost:3000' })
  await assert.rejects(() => billing.checkout('account', 'base', '48d2e91b-6af6-41a7-8764-c2002400111a'))
})

test('portal accepts the exact local legacy account marker but rejects conflicting ownership', async () => {
  const makeBilling = (metadata) => createBillingCheckout({
    stripe: {
      customers: { retrieve: async (id) => ({ id, livemode: false, metadata }) },
      billingPortal: { sessions: { create: async () => ({ url: 'https://example.test/portal' }) } },
    },
    store: { customerForAccount: async () => 'cus_fixture' },
    prices: { base: 'price_base', ai: 'price_ai' },
    returnOrigin: 'http://127.0.0.1:3000',
  })
  assert.equal((await makeBilling({ pc_local_account: 'verified-account' }).portal('verified-account')).url,
    'https://example.test/portal')
  await assert.rejects(() => makeBilling({
    previcloud_account_id: 'different-account', pc_local_account: 'verified-account',
  }).portal('verified-account'), /Billing customer unavailable/)
})
