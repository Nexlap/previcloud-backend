const crypto = require('node:crypto')

function createBillingMock(env) {
  if (env.PC_ENVIRONMENT !== 'local-test' || env.PC_ENABLE_LOCAL_SAAS !== 'true' ||
      env.PC_BILLING_PROVIDER !== 'mock') throw new Error('Billing mock requires local-test')
  const digest = (value) => crypto.createHash('sha256').update(value).digest('hex')
  return {
    prices: { retrieve: async (id) => ({
      livemode: false, active: true, currency: 'eur', unit_amount: id === 'price_mockbase' ? 399 : 999,
      recurring: { interval: 'month', interval_count: 1 },
    }) },
    customers: {
      create: async (body, options) => {
        const id = 'cus_' + body.metadata.previcloud_account_id.replace(/-/g, '')
        const customer = { id, livemode: false, metadata: body.metadata }
        return customer
      },
      retrieve: async (id) => {
        const match = /^cus_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/.exec(id)
        return match ? { id, livemode: false, metadata: { previcloud_account_id: match.slice(1).join('-') } } : { id, deleted: true }
      },
    },
    checkout: { sessions: {
      create: async (body, options) => {
        const id = 'cs_test_' + body.customer.slice(4) + digest(options.idempotencyKey)
        const session = { id, url: 'http://127.0.0.1:3000/mock-checkout/' + id,
          customer: body.customer, status: 'open', livemode: false, expires_at: Math.floor(Date.now() / 1000) + 3600 }
        return session
      },
      retrieve: async (id) => /^cs_test_[0-9a-f]{96}$/.test(id)
        ? { id, customer: 'cus_' + id.slice(8, 40), livemode: false, status: 'open', url: 'http://127.0.0.1:3000/mock-checkout/' + id }
        : { id, livemode: false, status: 'unknown' },
    } },
    billingPortal: { sessions: { create: async () => ({ url: 'http://127.0.0.1:3000/mock-portal' }) } },
  }
}

module.exports = { createBillingMock }
