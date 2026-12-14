const test = require('node:test')
const assert = require('node:assert/strict')
const { createProductionBilling } = require('../server/utils/stripeBillingProduction')
const { processOneBillingEvent } = require('../server/utils/stripeBillingWorker')
const { createProductionBillingWebhook } = require('../server/utils/stripeBillingProductionWebhook')
const { verifyBillingSnapshot } = require('../server/utils/stripeBillingReconcile')

const accountId = 'c0a80135-1111-4111-8111-111111111111'
const operationId = 'c0a80135-2222-4222-8222-222222222222'

test('Stripe Portal is pinned to a verified live configuration with cancellation at period end', async () => {
  const calls = []
  const stripe = {
    customers: { retrieve: async () => ({ id: 'cus_liveOwner', livemode: true,
      metadata: { previcloud_account_id: accountId, pc_billing_mode: 'live' } }) },
    billingPortal: {
      configurations: { retrieve: async (id) => ({ id, livemode: true, active: true,
        features: { subscription_cancel: { enabled: true, mode: 'at_period_end' } } }) },
      sessions: { create: async (payload) => { calls.push(payload); return { url: 'https://billing.stripe.com/session' } } },
    },
  }
  const billing = createProductionBilling({ stripe, supabase: { rpc: async () => ({ data: 'cus_liveOwner' }) },
    returnOrigin: 'https://previcloud.it', portalConfigurationId: 'bpc_liveConfig' })
  assert.equal((await billing.portal(accountId)).url, 'https://billing.stripe.com/session')
  assert.equal(calls[0].configuration, 'bpc_liveConfig')
  const unsafe = { ...stripe, billingPortal: { ...stripe.billingPortal,
    configurations: { retrieve: async () => ({ livemode: true, active: true,
      features: { subscription_cancel: { enabled: true, mode: 'immediately' } } }) } } }
  const unsafeBilling = createProductionBilling({ stripe: unsafe,
    supabase: { rpc: async () => ({ data: 'cus_liveOwner' }) },
    returnOrigin: 'https://previcloud.it', portalConfigurationId: 'bpc_liveConfig' })
  await assert.rejects(unsafeBilling.portal(accountId), /at period end/)
})

test('production checkout validates and uses the annual catalog RPC and live Stripe mode', async () => {
  const calls = []
  const db = { rpc: async (name, args) => {
    calls.push(name)
    if (name === 'saas_billing_claim_checkout') return { data: { result: 'claimed', lease_token: operationId, customer_id: null } }
    if (name === 'saas_billing_price_for_plan') return { data: 'price_liveProYear' }
    if (name === 'saas_billing_bind_customer' || name === 'saas_billing_save_checkout') return { data: true }
    throw new Error(`unexpected rpc ${name}`)
  } }
  const stripe = {
    prices: { retrieve: async () => ({ id: 'price_liveProYear', livemode: true, active: true, currency: 'eur', unit_amount: 9590, recurring: { interval: 'year', interval_count: 1 } }) },
    customers: { create: async () => ({ id: 'cus_liveOwner', livemode: true, metadata: { previcloud_account_id: accountId, pc_billing_mode: 'live' } }) },
    checkout: { sessions: { create: async () => ({ id: 'cs_liveSession', livemode: true, customer: 'cus_liveOwner', url: 'https://checkout.stripe.com/c/pay/cs_liveSession', expires_at: 1893456000 }) } },
  }
  const service = createProductionBilling({ stripe, supabase: db, returnOrigin: 'https://previcloud.it', portalConfigurationId: 'bpc_liveFixture' })
  const result = await service.checkout(accountId, 'ai', 'annual', operationId)
  assert.equal(result.url, 'https://checkout.stripe.com/c/pay/cs_liveSession')
  assert.deepEqual(calls, ['saas_billing_claim_checkout', 'saas_billing_price_for_plan', 'saas_billing_bind_customer', 'saas_billing_save_checkout'])
  assert.equal(calls.some((name) => name.startsWith('billing_test_')), false)
})

test('live worker reconciles a verified annual subscription only through production RPCs', async () => {
  const rpcCalls = []
  const supabase = { rpc: async (name, args) => {
    rpcCalls.push(name)
    if (name === 'saas_billing_price_for_plan') {
      const key = `${args.p_plan}_${args.p_period}`
      return { data: key === 'base_annual' ? 'price_liveBaseYear' : `price_${key.replace(/_/g, '')}` }
    }
    const values = {
      saas_billing_claim_event: [{ event_id: 'evt_live1', lease_token: operationId, event_type: 'customer.subscription.updated', event_created: 1800000000 }],
      saas_billing_account_for_customer: accountId,
      saas_billing_apply_verified_snapshot: 'applied',
    }
    return { data: values[name] }
  } }
  const subscription = {
    id: 'sub_live1', customer: 'cus_liveOwner', livemode: true, status: 'active', latest_invoice: 'in_live1', cancel_at_period_end: false,
    current_period_start: 1799000000, current_period_end: 1830536000,
    items: { data: [{ quantity: 1, current_period_start: 1799000000, current_period_end: 1830536000,
      price: { id: 'price_liveBaseYear', livemode: true, currency: 'eur', unit_amount: 3830, recurring: { interval: 'year', interval_count: 1 } } }] },
  }
  const provider = {
    retrieveEvent: async () => ({ id: 'evt_live1', type: 'customer.subscription.updated', livemode: true, created: 1800000000, data: { object: subscription } }),
    retrieveSubscription: async () => subscription,
    retrieveInvoice: async () => ({ id: 'in_live1', livemode: true, customer: 'cus_liveOwner', status: 'paid', paid: true, paid_out_of_band: false, subscription: 'sub_live1',
      lines: { data: [{ price: { id: 'price_liveBaseYear' }, quantity: 1 }] } }),
  }
  assert.equal(await processOneBillingEvent({ supabase, provider, mode: 'live' }), 'applied')
  assert.ok(rpcCalls.includes('saas_billing_apply_verified_snapshot'))
  assert.ok(rpcCalls.includes('saas_billing_price_for_plan'))
  assert.equal(rpcCalls.some((name) => name.startsWith('billing_test_')), false)
})

test('canceled Stripe subscription retains its verified paid-through status for period-end entitlement', async () => {
  const subscription = {
    id: 'sub_liveCanceled', customer: 'cus_liveOwner', livemode: true, status: 'canceled', latest_invoice: 'in_liveCanceled',
    current_period_start: 1799000000, current_period_end: 1830536000,
    items: { data: [{ quantity: 1, current_period_start: 1799000000, current_period_end: 1830536000,
      price: { id: 'price_liveBaseMonth', livemode: true, currency: 'eur', unit_amount: 399, recurring: { interval: 'month', interval_count: 1 } } }] },
  }
  const result = await verifyBillingSnapshot({
    provider: {
      retrieveSubscription: async () => subscription,
      retrieveInvoice: async () => ({ id: 'in_liveCanceled', livemode: true, customer: 'cus_liveOwner', status: 'paid', paid: true,
        paid_out_of_band: false, subscription: 'sub_liveCanceled', lines: { data: [{ price: { id: 'price_liveBaseMonth' }, quantity: 1 }] } }),
    },
    lookupAccount: async () => accountId, subscriptionId: 'sub_liveCanceled', mode: 'live',
    prices: { base_monthly: { id: 'price_liveBaseMonth', plan: 'base', period: 'monthly', cents: 399 } },
  })
  assert.equal(result.status, 'canceled')
  assert.equal(result.period, 'monthly')
})

test('production webhook persists only verified live platform events and acknowledges durable writes', async () => {
  const calls = []
  const webhook = createProductionBillingWebhook({
    stripe: { webhooks: { constructEvent: () => ({ id: 'evt_live2', type: 'invoice.paid', created: 1800000001, livemode: true }) } },
    supabase: { rpc: async (name, args) => { calls.push({ name, args }); return { data: 'stored' } } },
    webhookSecret: 'whsec_testPlaceholder',
  })
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
  await webhook({ body: Buffer.from('{"synthetic":true}'), headers: { 'stripe-signature': 'sig' } }, res)
  assert.equal(res.statusCode, 202)
  assert.equal(calls[0].name, 'saas_billing_store_event')
  assert.match(calls[0].args.p_payload_sha256, /^\\x[0-9a-f]{64}$/)
  assert.equal(Object.keys(calls[0].args).includes('payload'), false)
})

test('production webhook rejects Connect-scoped events', async () => {
  const webhook = createProductionBillingWebhook({
    stripe: { webhooks: { constructEvent: () => ({ id: 'evt_live3', type: 'account.updated', created: 1800000002, livemode: true, account: 'acct_connect' }) } },
    supabase: { rpc: async () => { throw new Error('must not persist Connect event') } },
    webhookSecret: 'whsec_testPlaceholder',
  })
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
  await webhook({ body: Buffer.from('{}'), headers: { 'stripe-signature': 'sig' } }, res)
  assert.equal(res.statusCode, 400)
})
