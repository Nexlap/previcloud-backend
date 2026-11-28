const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createBillingProvider } = require('../server/utils/stripeBillingProvider')
const { createBillingMock } = require('../server/utils/stripeBillingMock')

const config = {
  PC_ENVIRONMENT: 'local-test',
  PC_ENABLE_LOCAL_SAAS: 'true',
  PC_BILLING_PROVIDER: 'stripe-test',
  STRIPE_BILLING_TEST_SECRET_KEY: 'sk_test_localfixture',
  STRIPE_BILLING_TEST_WEBHOOK_SECRET: 'whsec_localfixture',
  STRIPE_BILLING_BASE_PRICE_ID: 'price_localbase',
  STRIPE_BILLING_AI_PRICE_ID: 'price_localai',
}

test('constructs only a test-mode Stripe provider in local-test and exposes configured price IDs', () => {
  assert.throws(() => createBillingProvider({ ...config, PC_ENVIRONMENT: 'production' }), /local-test/)
  assert.throws(() => createBillingProvider({ ...config, STRIPE_BILLING_TEST_SECRET_KEY: 'sk_live_fixture' }), /test secret key/)
  const provider = createBillingProvider(config)
  assert.deepEqual(provider.prices, { base: config.STRIPE_BILLING_BASE_PRICE_ID, ai: config.STRIPE_BILLING_AI_PRICE_ID })
  for (const method of ['retrieveEvent', 'retrieveSubscription', 'retrieveInvoice']) assert.equal(typeof provider[method], 'function')
})

test('mock Billing provider cannot be created outside local-test SaaS', () => {
  assert.throws(() => createBillingMock({ PC_ENVIRONMENT: 'production', PC_ENABLE_LOCAL_SAAS: 'true', PC_BILLING_PROVIDER: 'mock' }), /local-test/)
  assert.throws(() => createBillingMock({ PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'false', PC_BILLING_PROVIDER: 'mock' }), /local-test/)
})
