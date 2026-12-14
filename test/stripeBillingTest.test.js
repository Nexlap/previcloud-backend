const { test } = require('node:test')
const assert = require('node:assert/strict')
const Stripe = require('stripe')
const { readBillingTestConfig, createBillingTestWebhook } = require('../server/utils/stripeBillingTest')

const env = {
  PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'true',
  STRIPE_BILLING_TEST_SECRET_KEY: 'sk_test_fixture',
  STRIPE_BILLING_TEST_WEBHOOK_SECRET: 'whsec_fixture',
  STRIPE_BILLING_BASE_PRICE_ID: 'price_basefixture',
  STRIPE_BILLING_AI_PRICE_ID: 'price_aifixture',
}

async function send(handler, body, signature) {
  const response = { status(code) { this.code = code; return this }, json(data) { this.data = data; return this } }
  await handler({ body: Buffer.from(body), headers: { 'stripe-signature': signature } }, response)
  return response.code
}

test('Billing rejects live keys and invalid local configuration', () => {
  assert.throws(() => readBillingTestConfig({ ...env, STRIPE_BILLING_TEST_SECRET_KEY: 'sk_live_fixture' }))
  assert.throws(() => readBillingTestConfig({ ...env, PC_ENVIRONMENT: 'production' }))
  assert.throws(() => readBillingTestConfig({ ...env, STRIPE_BILLING_AI_PRICE_ID: env.STRIPE_BILLING_BASE_PRICE_ID }))
  assert.equal(readBillingTestConfig(env).prices.base, env.STRIPE_BILLING_BASE_PRICE_ID)
})

test('Stripe SDK verifies raw body and refuses live or unpersisted events', async () => {
  const stripe = new Stripe(env.STRIPE_BILLING_TEST_SECRET_KEY)
  const handler = createBillingTestWebhook(env)
  const payload = JSON.stringify({ id: 'evt_fixture', type: 'invoice.paid', livemode: false, api_version: '2026-05-27.dahlia' })
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: env.STRIPE_BILLING_TEST_WEBHOOK_SECRET })
  assert.equal(await send(handler, payload, signature), 503)
  assert.equal(await send(handler, payload + ' ', signature), 400)
  const live = JSON.stringify({ id: 'evt_livefixture', type: 'invoice.paid', livemode: true })
  const liveSignature = stripe.webhooks.generateTestHeaderString({ payload: live, secret: env.STRIPE_BILLING_TEST_WEBHOOK_SECRET })
  assert.equal(await send(handler, live, liveSignature), 400)
  const connect = JSON.stringify({ id: 'evt_connectfixture', type: 'invoice.paid', livemode: false, account: 'acct_testfixture' })
  const connectSignature = stripe.webhooks.generateTestHeaderString({ payload: connect, secret: env.STRIPE_BILLING_TEST_WEBHOOK_SECRET })
  assert.equal(await send(handler, connect, connectSignature), 400)
})

test('verified test event uses storage and remains retryable after storage failure', async () => {
  const stripe = new Stripe(env.STRIPE_BILLING_TEST_SECRET_KEY)
  const payload = JSON.stringify({ id: 'evt_fixture', type: 'invoice.paid', livemode: false, created: 123 })
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: env.STRIPE_BILLING_TEST_WEBHOOK_SECRET })
  let calls = 0
  const handler = createBillingTestWebhook(env, async () => { calls++; return 'stored' })
  assert.equal(await send(handler, payload, signature), 202)
  assert.equal(calls, 1)
  assert.equal(await send(handler, payload + ' ', signature), 400)
  assert.equal(calls, 1)
  assert.equal(await send(createBillingTestWebhook(env, async () => { throw new Error('offline') }), payload, signature), 503)
})
