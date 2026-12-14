const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const { once } = require('node:events')
const { mountSaasBillingCheckout } = require('../server/routes/saasBillingCheckout')
const { createSaasProductionRouter } = require('../server/routes/saasProduction')

const accountId = 'c0a80135-1111-4111-8111-111111111111'
const operationId = 'd1a80135-1111-4111-8111-111111111111'

async function withServer({ billingService, verifyUser = async () => ({ id: accountId }), trialCalls = [] }, run) {
  const app = express()
  app.use(express.json())
  app.use(mountSaasBillingCheckout(express.Router(), { verifyUser, billingService }))
  app.post('/api/saas/trial', (_req, res) => { trialCalls.push(true); res.json({ ok: true }) })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try { await run(`http://127.0.0.1:${server.address().port}`, trialCalls) }
  finally { await new Promise((resolve) => server.close(resolve)) }
}

async function post(base, body) {
  const response = await fetch(`${base}/api/saas/billing/checkout`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, json: await response.json() }
}

test('Checkout Test promo is normalized and routed once through the Test billing adapter', async () => {
  const calls = []
  const billingService = { acceptsPromotions: true, acceptsReferralCredits: true,
    checkout: async (...args) => { calls.push(args); return { url: 'https://checkout.stripe.test/session' } } }
  await withServer({ billingService }, async (base, trialCalls) => {
    const result = await post(base, { plan: 'base', operationId, promoCode: ' spring-20 ' })
    assert.equal(result.status, 200)
    assert.deepEqual(calls, [[accountId, 'base', 'monthly', operationId, 'SPRING-20', false]])
    assert.deepEqual(trialCalls, [])
  })
})

test('Checkout Test referral credit is passed exclusively and never stacks with a promo', async () => {
  const calls = []
  const billingService = { acceptsPromotions: true, acceptsReferralCredits: true,
    checkout: async (...args) => { calls.push(args); return { url: 'https://checkout.stripe.test/session' } } }
  await withServer({ billingService }, async (base) => {
    const credit = await post(base, { plan: 'ai', billingPeriod: 'annual', operationId, useReferralCredit: true })
    assert.equal(credit.status, 200)
    assert.deepEqual(calls, [[accountId, 'ai', 'annual', operationId, null, true]])
    const stacked = await post(base, { plan: 'ai', operationId, promoCode: 'SAVE10', useReferralCredit: true })
    assert.equal(stacked.status, 400)
    assert.equal(calls.length, 1)
  })
})

test('Checkout rejects promotion and credit on an adapter without explicit Test capabilities', async () => {
  let called = false
  const liveAdapter = { acceptsPromotions: false, acceptsReferralCredits: false,
    checkout: async () => { called = true; return { url: 'unexpected' } } }
  await withServer({ billingService: liveAdapter }, async (base) => {
    assert.equal((await post(base, { plan: 'base', operationId, promoCode: 'SAVE10' })).status, 400)
    assert.equal((await post(base, { plan: 'base', operationId, useReferralCredit: true })).status, 400)
    assert.equal(called, false)
  })
})

test('Checkout rejects legal/trial fields and never invokes the trial flow', async () => {
  const billingService = { checkout: async () => ({ url: 'https://checkout.stripe.test/session' }) }
  await withServer({ billingService }, async (base, trialCalls) => {
    const result = await post(base, { plan: 'base', operationId, acceptTerms: true, acceptPrivacy: true })
    assert.equal(result.status, 400)
    assert.deepEqual(trialCalls, [])
  })
})

test('production SaaS router mounts the isolated checkout module without changing trial/legal handlers', async () => {
  const calls = []
  const billing = { acceptsPromotions: true, acceptsReferralCredits: true,
    checkout: async (...args) => { calls.push(args); return { url: 'https://checkout.stripe.test/session' } } }
  const app = express(); app.use(express.json())
  app.use(createSaasProductionRouter({ db: { rpc: async () => ({ data: null, error: null }) },
    verifyUser: async () => ({ id: accountId }), billing, env: {} }).router)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const response = await post(`http://127.0.0.1:${server.address().port}`, {
      plan: 'base', operationId, useReferralCredit: true,
    })
    assert.equal(response.status, 200)
    assert.deepEqual(calls, [[accountId, 'base', 'monthly', operationId, null, true]])
  } finally { await new Promise((resolve) => server.close(resolve)) }
})

test('with production Billing flags disabled the SaaS router starts and Checkout stays unavailable', async () => {
  let checkoutCalls = 0
  const app = express(); app.use(express.json())
  app.use(createSaasProductionRouter({ db: { rpc: async () => ({ data: null, error: null }) },
    verifyUser: async () => ({ id: accountId }), env: {} }).router)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const result = await post(`http://127.0.0.1:${server.address().port}`, { plan: 'base', operationId })
    assert.equal(result.status, 503)
    assert.deepEqual(result.json, { code: 'BILLING_UNAVAILABLE' })
    assert.equal(checkoutCalls, 0)
  } finally { await new Promise((resolve) => server.close(resolve)) }
})

test('production Stripe Billing Test Checkout and Portal are restricted to the configured QA account', async () => {
  let currentAccount = accountId
  const calls = []
  const billing = {
    acceptsPromotions: true, acceptsReferralCredits: true,
    checkout: async (...args) => { calls.push(['checkout', ...args]); return { url: 'https://checkout.stripe.com/test' } },
    portal: async (...args) => { calls.push(['portal', ...args]); return { url: 'https://billing.stripe.com/test' } },
  }
  const env = {
    PC_ENVIRONMENT: 'production', PC_ENABLE_PRODUCTION_SAAS: 'true',
    PC_ENABLE_PRODUCTION_BILLING_TEST: 'true', PC_BILLING_PROVIDER: 'stripe-test',
    PC_BILLING_RETURN_ORIGIN: 'https://previcloud.it', PC_BILLING_TEST_ACCOUNT_IDS: accountId,
    STRIPE_BILLING_TEST_SECRET_KEY: 'sk_test_fixture', STRIPE_BILLING_TEST_WEBHOOK_SECRET: 'whsec_fixture',
    STRIPE_BILLING_TEST_BASE_MONTHLY_PRICE_ID: 'price_testBase',
    STRIPE_BILLING_TEST_PRO_MONTHLY_PRICE_ID: 'price_testPro',
    STRIPE_BILLING_TEST_BASE_ANNUAL_PRICE_ID: 'price_testBaseYear',
    STRIPE_BILLING_TEST_PRO_ANNUAL_PRICE_ID: 'price_testProYear',
    STRIPE_BILLING_TEST_PORTAL_CONFIGURATION_ID: 'bpc_testFixture',
  }
  const accessData = { profile_exists: true, status: 'inactive', plan: null, source: 'none',
    can_write: false, can_ai: false, conflicting_contracts: false, trial_ends_at: null, access_ends_at: null }
  const db = { rpc(name) {
    const data = name === 'saas_effective_access' ? accessData : null
    const result = { data, error: null, single: () => Promise.resolve({ data, error: null }),
      then: (resolve, reject) => Promise.resolve({ data, error: null }).then(resolve, reject) }
    return result
  } }
  const app = express(); app.use(express.json())
  app.use(createSaasProductionRouter({ db,
    verifyUser: async () => ({ id: currentAccount }), billing, env }).router)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    currentAccount = 'e0a80135-1111-4111-8111-111111111111'
    const deniedCheckout = await post(base, { plan: 'base', operationId })
    assert.equal(deniedCheckout.status, 403)
    assert.deepEqual(deniedCheckout.json, { code: 'BILLING_TEST_ACCOUNT_NOT_ALLOWED' })
    const deniedPortalResponse = await fetch(`${base}/api/saas/billing/portal`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
    assert.equal(deniedPortalResponse.status, 403)
    const deniedEntitlementResponse = await fetch(`${base}/api/saas/entitlement`)
    assert.equal((await deniedEntitlementResponse.json()).billingTestAllowed, false)
    currentAccount = accountId
    const allowedEntitlementResponse = await fetch(`${base}/api/saas/entitlement`)
    assert.equal((await allowedEntitlementResponse.json()).billingTestAllowed, true)
    const allowedCheckout = await post(base, { plan: 'base', operationId })
    assert.equal(allowedCheckout.status, 200)
    const allowedPortalResponse = await fetch(`${base}/api/saas/billing/portal`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
    assert.equal(allowedPortalResponse.status, 200)
    assert.deepEqual(calls.map(([kind]) => kind), ['checkout', 'portal'])
  } finally { await new Promise((resolve) => server.close(resolve)) }
})
